"""Train the upscaler.

    python3 train.py CHANNELS MIDDLE_LAYERS STEPS OUT --data data.npz --val VAL_FOLDER [--resume OUT.pt] [--lr 1.5e-3]

The shipped model: `train.py 8 3 12000 model`. It trains on a CPU in minutes."""
import argparse, glob, pickle, time, numpy as np, torch, torch.nn as nn, torch.nn.functional as F
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument('channels', type=int); ap.add_argument('middle', type=int); ap.add_argument('steps', type=int); ap.add_argument('out')
ap.add_argument('--data', default='data.npz'); ap.add_argument('--val', required=True); ap.add_argument('--resume'); ap.add_argument('--lr', type=float, default=1.5e-3)
args = ap.parse_args()
C, MID, L = args.channels, args.middle, args.middle + 2
torch.manual_seed(1)
rng = np.random.default_rng(3)
d = np.load(args.data)
HR = [d[f'h{i}'] for i in range(int(d['n']))]; LR = [d[f'l{i}'] for i in range(int(d['n']))]

a = [-0.0234375, 0.2265625, 0.8671875, -0.0703125, 0.0]; b = a[::-1]
K = torch.tensor(np.stack([np.outer(y, x) for y in (a, b) for x in (a, b)]), dtype=torch.float32)[:, None]


def base_up(x):
    """Catmull-Rom 2x at pixel centres, the same weights as the shader (src/render/sr.ts)."""
    return F.pixel_shuffle(F.conv2d(F.pad(x, (2, 2, 2, 2), 'replicate'), K), 2)


class Rep(nn.Module):
    """Trains as 3x3 (4x wider) -> 1x1, plus identity; folds into the single 3x3 layer that ships."""

    def __init__(s, i, o, e, small=1.0):
        super().__init__()
        s.w3 = nn.Parameter(torch.empty(e, i, 3, 3)); nn.init.kaiming_normal_(s.w3, nonlinearity='relu')
        s.b3 = nn.Parameter(torch.zeros(e))
        s.w1 = nn.Parameter(torch.randn(o, e) * (small / e ** 0.5)); s.b1 = nn.Parameter(torch.zeros(o))
        identity = torch.zeros(o, i, 3, 3)
        if i == o:
            for c in range(o): identity[c, c, 1, 1] = 1
        s.register_buffer('I', identity)

    def fold(s):
        return (s.w1 @ s.w3.flatten(1)).view(s.w1.shape[0], *s.w3.shape[1:]) + s.I, s.w1 @ s.b3 + s.b1


class Net(nn.Module):
    def __init__(s):
        super().__init__()
        s.layers = nn.ModuleList([Rep(1, C, 4 * C)] + [Rep(C, C, 4 * C, 0.2) for _ in range(MID)] + [Rep(C, 4, 4 * C, 0.02)])
        s.act = nn.ParameterList([nn.Parameter(torch.full((C,), 0.1)) for _ in range(MID + 1)])

    def forward(s, x):
        x = x - 0.5
        for k, layer in enumerate(s.layers[:-1]):
            x = F.prelu(F.conv2d(x, *layer.fold()), s.act[k])
        return F.conv2d(x, *s.layers[-1].fold())

    def export(s):
        out = []
        for k, layer in enumerate(s.layers):
            w, bias = layer.fold()
            slope = None if k == len(s.layers) - 1 else s.act[k].detach().numpy().astype(np.float32)
            out.append(dict(w=w.detach().numpy().astype(np.float32), b=bias.detach().numpy().astype(np.float32), a=slope))
        return out


P = 32 + 2 * L                                   # half-size patch; 32x32 of it survives the unpadded layers
weights = np.array([h.size for h in HR], float); weights /= weights.sum()


def sample(n):
    xs = np.empty((n, 1, P, P), np.uint8); ys = np.empty((n, 1, 2 * P, 2 * P), np.uint8)
    k = 0
    while k < n:
        i = rng.choice(len(HR), p=weights); v = rng.integers(LR[i].shape[0])
        h, w = LR[i].shape[1:]
        y, x = rng.integers(h - P), rng.integers(w - P)
        t = HR[i][2 * y:2 * y + 2 * P, 2 * x:2 * x + 2 * P]
        if t[::3, ::3].std() < 6 and rng.random() < 0.85: continue          # learn mostly where there is detail
        s = LR[i][v, y:y + P, x:x + P]
        r = rng.integers(8)
        if r & 1: s, t = s[::-1], t[::-1]
        if r & 2: s, t = s[:, ::-1], t[:, ::-1]
        if r & 4: s, t = s.T, t.T
        xs[k, 0], ys[k, 0] = s, t; k += 1
    return torch.from_numpy(xs.astype(np.float32) / 255), torch.from_numpy(ys.astype(np.float32) / 255)


def predict(net, x):
    """Prediction and plain Catmull-Rom for the region that survives the layers."""
    base = base_up(x)[:, :, 2 * L:-2 * L, 2 * L:-2 * L]
    return base + F.pixel_shuffle(net(x), 2), base


def validation():
    out = []
    for f in sorted(glob.glob(args.val + '/*.png')):
        im = Image.open(f).convert('RGB'); im = im.crop((0, 0, im.width // 2 * 2, im.height // 2 * 2))
        y = lambda q: torch.from_numpy(np.asarray(q, np.float32) @ np.array([0.299, 0.587, 0.114], np.float32) / 255)[None, None]
        for flt in (Image.BOX, Image.BICUBIC):
            out.append((y(im.resize((im.width // 2, im.height // 2), flt)), y(im)))
    return out


VAL = validation()


def validate(net):
    ours, plain = [], []
    with torch.no_grad():
        for x, t in VAL:
            y, base = predict(net, x); t = t[:, :, 2 * L:-2 * L, 2 * L:-2 * L]
            ours.append(-10 * torch.log10(F.mse_loss(y.clamp(0, 1), t))); plain.append(-10 * torch.log10(F.mse_loss(base.clamp(0, 1), t)))
    return float(np.mean(ours)), float(np.mean(plain))


net = Net(); ema = Net()
if args.resume: net.load_state_dict(torch.load(args.resume))
ema.load_state_dict(net.state_dict())
opt = torch.optim.Adam(net.parameters(), lr=args.lr)
sch = torch.optim.lr_scheduler.OneCycleLR(opt, args.lr, total_steps=args.steps, pct_start=0.05, div_factor=5, final_div_factor=60)
t0 = time.time()
for step in range(1, args.steps + 1):
    x, t = sample(32)
    y, _ = predict(net, x); e = y - t[:, :, 2 * L:-2 * L, 2 * L:-2 * L]
    gx, gy = e[..., 1:] - e[..., :-1], e[..., 1:, :] - e[..., :-1, :]
    loss = torch.sqrt(e * e + 1e-6).mean() + 0.5 * (gx.abs().mean() + gy.abs().mean())     # the gradient term keeps texture
    opt.zero_grad(); loss.backward(); torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0); opt.step(); sch.step()
    with torch.no_grad():
        m = min(0.999, step / (step + 50))
        for pe, pn in zip(ema.parameters(), net.parameters()): pe.mul_(m).add_(pn, alpha=1 - m)
    if step % 500 == 0 or step == args.steps:
        v, vb = validate(ema)
        print(f'step {step} loss {loss.item():.5f} val {v:.3f} dB (bicubic {vb:.3f}) {(time.time() - t0) / step * 1000:.1f} ms/step', flush=True)
        torch.save(ema.state_dict(), args.out + '.pt')
        pickle.dump(ema.export(), open(args.out + '.pkl', 'wb'))
