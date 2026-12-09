/**
 * Keeps a source for rotation/annotation redraws after the decoder callback.
 * Persistent canvases keep their pixels; VideoFrames/ImageBitmaps are closed by
 * their callers and must be copied into a separate, owned 2D canvas first.
 */
export class SourceFrameCache {
  private ownedCanvas: HTMLCanvasElement | null = null;
  private lastFrame: HTMLCanvasElement | null = null;

  constructor(private readonly createCanvas: () => HTMLCanvasElement = () => document.createElement('canvas')) {}

  get current(): HTMLCanvasElement | null { return this.lastFrame; }

  retain(canvas: HTMLCanvasElement): void {
    this.lastFrame = canvas;
  }

  copy(source: CanvasImageSource, width: number, height: number): void {
    const canvas = this.ownedCanvas ??= this.createCanvas();
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas untuk menyimpan frame tidak tersedia.');
    context.drawImage(source, 0, 0, width, height);
    this.lastFrame = canvas;
  }
}
