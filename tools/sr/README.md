# The upscaling network

`src/render/srweights.ts` holds a small network that doubles a picture's brightness channel inside WebGL 2
(see `src/render/sr.ts`). It was written and trained for this app; no third-party weights are included.
It has 5 layers of 8 channels, about 2,100 multiply-adds per source pixel, so preview, export and phones all use it.
A 6 x 16 model, nearly five times the work, scored no better on the held-out photos.

Training data: the CLIC 2025 photographs (Unsplash License) from <https://github.com/imazen/codec-corpus>
(`clic2025/`). Scores are taken on that repository's `gb82/` photographs (CC0), which are not used for training.

To retrain (CPU is enough; needs `numpy pillow scipy torch`):

    python3 prep.py  codec-corpus/clic2025 data.npz
    python3 train.py 8 3 12000 model --data data.npz --val codec-corpus/gb82
    python3 export.py model.pkl ../../src/render/srweights.ts

The design follows ideas that are standard in small super-resolution networks: learn the correction on top of a
bicubic enlargement, rearrange four outputs into 2x2 pixels, and train with wider layers that fold into single 3x3
ones afterwards.
