/** The cells a picture is shrunk to before its colours are compared: a small window on a dark screen still shows. */
const CELLS = { width: 16, height: 10 };
/** How far apart, 0 to 255 on any channel, the cells may be and still read as one colour (a JPEG's noise). */
const NOISE = 12;

/** Whether pixels (RGBA, as `getImageData` gives them) are all one colour, give or take a JPEG's noise. */
export function oneColour(pixels: ArrayLike<number>): boolean {
  if (pixels.length < 4) return false;
  for (let channel = 0; channel < 3; channel++) {
    let lo = 255;
    let hi = 0;
    for (let i = channel; i < pixels.length; i += 4) {
      const v = pixels[i] ?? 0;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi - lo > NOISE) return false;
  }
  return true;
}

/**
 * Whether a loaded picture shows one colour only, as a screen that draws nothing yet, or went dark, does. False where
 * it can't be read (no canvas).
 */
export function isOneColour(img: HTMLImageElement): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = CELLS.width;
  canvas.height = CELLS.height;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  if (!g || typeof g.getImageData !== "function") return false;
  try {
    g.drawImage(img, 0, 0, CELLS.width, CELLS.height);
    const cells = g.getImageData(0, 0, CELLS.width, CELLS.height)?.data;
    return cells ? oneColour(cells) : false;
  } catch {
    return false;
  }
}
