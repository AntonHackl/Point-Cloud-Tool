import { mainContact, rankTouching, type TouchingReply, type TouchingRequest, type TouchingSearch } from './touching'

/** The search of the last rank request: the main-part request that follows reuses it. */
let search: TouchingSearch | undefined

self.onmessage = ({ data }: MessageEvent<TouchingRequest>) => {
  let reply: TouchingReply
  if (data.kind === 'rank') {
    search = data.search
    reply = { kind: 'rank', touches: rankTouching(search) }
  } else {
    const current = search!
    reply = { kind: 'main', main: data.groups.map(({ group, xyz }) => [group, mainContact(current, xyz, group)]) }
  }
  self.postMessage(reply)
}
