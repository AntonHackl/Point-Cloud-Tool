export class Crosshair {
  private readonly context: CanvasRenderingContext2D | null
  private ratio = 0

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly armLength: number,
    private readonly strokeWidth: number,
    private readonly color: string,
  ) {
    this.context = canvas.getContext('2d')
  }

  place(x: number, y: number, viewport: DOMRectReadOnly) {
    const ratio = window.devicePixelRatio || 1
    if (this.ratio !== ratio) this.paint(ratio)
    const halfSize = this.canvas.width / 2
    this.canvas.style.left = Math.round((viewport.left + x) * ratio - halfSize) / ratio - viewport.left + 'px'
    this.canvas.style.top = Math.round((viewport.top + y) * ratio - halfSize) / ratio - viewport.top + 'px'
  }

  private paint(ratio: number) {
    this.ratio = ratio
    const arm = Math.round(this.armLength * ratio)
    const stroke = Math.max(1, Math.round(this.strokeWidth * ratio))
    const border = Math.max(1, Math.round(ratio))
    const size = 2 * (arm + border) + stroke
    this.canvas.width = this.canvas.height = size
    this.canvas.style.width = this.canvas.style.height = size / ratio + 'px'
    const context = this.context
    if (!context) return

    context.fillStyle = '#0d171d'
    context.fillRect(0, arm, size, stroke + border * 2)
    context.fillRect(arm, 0, stroke + border * 2, size)
    context.fillStyle = this.color
    context.fillRect(border, arm + border, size - border * 2, stroke)
    context.fillRect(arm + border, border, stroke, size - border * 2)
  }
}
