/** What tabs of the viewer tell each other about the plot they show. */
type TabMessage = { kind: 'open' | 'here'; plot: string; tab: string }

/** The part of `BroadcastChannel` the tabs use. */
export type TabChannel = {
  postMessage(message: TabMessage): void
  onmessage: ((event: { data: TabMessage }) => void) | null
}

const CHANNEL = 'point-cloud-tool-plots'

function defaultChannel(): TabChannel | undefined {
  try {
    return typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANNEL) as unknown as TabChannel
  } catch {
    return undefined
  }
}

/**
 * Notices when the plot in view is open in another tab or window of the same
 * browser, where edits would conflict with this tab's. Both tabs hear of it.
 */
export class PlotTabs {
  private plot: string | undefined
  private readonly tab = Math.random().toString(36).slice(2) + Date.now().toString(36)

  constructor(
    private readonly onShared: (plot: string) => void,
    private readonly channel: TabChannel | undefined = defaultChannel(),
  ) {
    if (this.channel) this.channel.onmessage = event => this.receive(event.data)
  }

  /** Announces the plot this tab shows now, or none. */
  show(plot: string | undefined) {
    this.plot = plot
    if (plot) this.channel?.postMessage({ kind: 'open', plot, tab: this.tab })
  }

  private receive(message: TabMessage) {
    if (!message || message.tab === this.tab || !this.plot || message.plot !== this.plot) return
    if (message.kind === 'open') this.channel?.postMessage({ kind: 'here', plot: this.plot, tab: this.tab })
    this.onShared(this.plot)
  }
}
