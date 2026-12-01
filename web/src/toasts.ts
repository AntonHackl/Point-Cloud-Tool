export type ToastOptions = {
  /** A button in the toast, such as Undo. */
  action?: { label: string; run(): void }
  error?: boolean
  /** Replaces the earlier toast of the same kind, so only the latest edit offers Undo. */
  kind?: string
  duration?: number
}

/** Short messages near the bottom of the view that disappear on their own. */
export class Toasts {
  constructor(private readonly container: HTMLElement) {}

  show(message: string, options: ToastOptions = {}) {
    if (options.kind) {
      for (const old of this.container.querySelectorAll<HTMLElement>('[data-kind="' + options.kind + '"]')) old.remove()
    }
    const toast = document.createElement('div')
    toast.className = 'toast'
    toast.setAttribute('role', options.error ? 'alert' : 'status')
    if (options.error) toast.dataset.error = 'true'
    if (options.kind) toast.dataset.kind = options.kind
    const text = document.createElement('span')
    text.textContent = message
    toast.append(text)
    if (options.action) {
      const { label, run } = options.action
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.addEventListener('mousedown', event => event.preventDefault())
      button.addEventListener('click', () => {
        toast.remove()
        run()
      })
      toast.append(button)
    }
    this.container.append(toast)
    while (this.container.children.length > 3) this.container.firstElementChild!.remove()
    setTimeout(() => toast.remove(), options.duration ?? (options.error ? 8000 : 5000))
  }

  clear(kind?: string) {
    for (const toast of this.container.querySelectorAll(kind ? '[data-kind="' + kind + '"]' : '.toast')) toast.remove()
  }
}
