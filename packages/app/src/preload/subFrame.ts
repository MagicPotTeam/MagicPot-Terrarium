// packages/app/src/preload/subFrame.ts
// What a frame inside the window gets: nothing of MagicPot, no WebRTC, which no content security
// policy of this Chromium covers, and the default policy for trusted scripts. Nothing else may be
// done here.
import { contextBridge } from 'electron'

/** Only a web page that is nowhere inside the KohakuTerrarium panel keeps WebRTC. */
function keepsWebRtc(): boolean {
  try {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return false
    const above = Array.from(location.ancestorOrigins)
    // An origin that says nothing could be anything, so it counts as one of the panel.
    return (
      above.length > 0 &&
      above.every((origin) => origin !== 'null' && !origin.startsWith('kt-panel:'))
    )
  } catch {
    return false
  }
}

/** Sent into the frame's own world as text: it may use nothing from this file. */
function lockDownWorld(): void {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection'])
    Reflect.deleteProperty(window, name)
  try {
    // A frame that goes to `javascript:` starts anew with WebRTC, as no preload runs in it. The
    // documents of the panel ask for trusted scripts, and this turns such an address down. It
    // only passes on what else is asked about, so a frame that has it without asking loses nothing.
    const { trustedTypes } = window as unknown as {
      trustedTypes?: { createPolicy(name: string, rules: object): unknown }
    }
    // The rules are asked after the page's scripts have run, which may have changed any method of
    // any object. So they call none: they read the characters a string holds, and compare them.
    const holds = (text: string, word: string): boolean => {
      for (let at = 0; at + word.length <= text.length; at += 1) {
        let same = 0
        while (same < word.length && text[at + same] === word[same]) same += 1
        if (same === word.length) return true
      }
      return false
    }
    // A document that the panel serves from its own address, KohakuTerrarium's page above all, runs
    // no script from anywhere else: what it loaded from a public site would have all that the page
    // has. The frames of apps have documents and rules of their own (`about:srcdoc` and the like),
    // and what they may load is not touched here.
    let scriptAddress = (text: string): string | null => text
    if (location.protocol === 'kt-panel:') {
      const own = `kt-panel://${location.host}/`
      // The panel's files are served under a host of their own (main/ktPanel/panelProtocol.ts).
      const files = `kt-panel://${location.host}.files/`
      const blobs = `blob:${own}`
      // Taken before any script of the page runs, so that the rule calls nothing it can change.
      const Address = URL
      const hrefOf = Object.getOwnPropertyDescriptor(URL.prototype, 'href')!.get!
      const baseOf = Object.getOwnPropertyDescriptor(Node.prototype, 'baseURI')!.get!
      const apply = Reflect.apply
      const page = document
      const begins = (text: string, start: string): boolean => {
        for (let at = 0; at < start.length; at += 1) if (text[at] !== start[at]) return false
        return true
      }
      scriptAddress = (text) => {
        let address: string
        try {
          // What would be loaded: the address against the base the page has at this moment. It is
          // handed on whole, so that a later base changes nothing.
          address = apply(hrefOf, new Address(text, apply(baseOf, page, []) as string), [])
        } catch {
          return null
        }
        return begins(address, own) || begins(address, files) || begins(address, blobs)
          ? address
          : null
      }
    }
    trustedTypes?.createPolicy('default', {
      createHTML: (text: string) => text,
      createScriptURL: (text: string) => scriptAddress(text),
      // The sink of a `javascript:` address is a place in `location`, or a navigation; what else
      // is evaluated passes. A sink that is not told is turned down.
      createScript: (text: string, _type: string, sink: unknown) =>
        typeof sink !== 'string' || sink === '' || holds(sink, 'ocation') || holds(sink, 'avigat')
          ? null
          : text
    })
  } catch {
    // A frame may forbid the policy with a rule of its own. WebRTC is gone by now.
  }
}

export function lockDownSubFrame(): void {
  try {
    if (!keepsWebRtc()) contextBridge.executeInMainWorld({ func: lockDownWorld })
  } catch (error) {
    console.error('[preload] could not lock down a frame:', error)
  }
}
