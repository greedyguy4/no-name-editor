"""Make training pairs for the upscaler.  python3 prep.py PHOTO_FOLDER data.npz
Each photo becomes its brightness at full size plus eight half-size versions, degraded the ways real video is."""
import io, sys, glob, numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter

rng = np.random.default_rng(7)


def luma(a): return np.clip(np.rint(a @ np.array([0.299, 0.587, 0.114], np.float32)), 0, 255).astype(np.uint8)
def u8(a): return np.clip(np.rint(a), 0, 255).astype(np.uint8)
def down(a, f): return np.asarray(Image.fromarray(a).resize((a.shape[1] // 2, a.shape[0] // 2), f))
def blur(a, s): return u8(gaussian_filter(a.astype(np.float32), (s, s, 0)))
def noise(a, s): return u8(a + rng.normal(0, s, a.shape[:2])[..., None] + rng.normal(0, s * 0.35, a.shape))


def jpg(a, q):
    b = io.BytesIO()
    Image.fromarray(a).save(b, 'JPEG', quality=q, subsampling=2)
    return np.asarray(Image.open(b).convert('RGB'))


VARIANTS = [
    lambda h: down(h, Image.BOX),
    lambda h: down(h, Image.BICUBIC),
    lambda h: down(h, Image.LANCZOS),
    lambda h: jpg(down(h, Image.BOX), 88),
    lambda h: jpg(down(h, Image.BICUBIC), 68),
    lambda h: down(blur(h, 0.8), Image.BOX),
    lambda h: jpg(noise(down(blur(h, 1.0), Image.BICUBIC), 1.2), 85),
    lambda h: noise(down(h, Image.BILINEAR), 1.8),
]

if __name__ == '__main__':
    out = {}
    files = sorted(glob.glob(sys.argv[1] + '/**/*.png', recursive=True))
    for i, f in enumerate(files):
        a = np.asarray(Image.open(f).convert('RGB'))
        a = a[:a.shape[0] // 2 * 2, :a.shape[1] // 2 * 2]
        out[f'h{i}'] = luma(a.astype(np.float32))
        out[f'l{i}'] = np.stack([luma(v(a).astype(np.float32)) for v in VARIANTS])
    np.savez(sys.argv[2], n=len(files), **out)
    print(len(files), 'photos')
