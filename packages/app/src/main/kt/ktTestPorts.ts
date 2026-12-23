/**
 * Ports that the WHATWG Fetch Standard blocks ("bad ports").
 * Source: https://fetch.spec.whatwg.org/#port-blocking
 * Keep this list in sync with the standard when Node's fetch implementation does.
 */
export const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  1, // tcpmux
  7, // echo
  9, // discard
  11, // systat
  13, // daytime
  15, // netstat
  17, // qotd
  19, // chargen
  20, // ftp data
  21, // ftp control
  22, // ssh
  23, // telnet
  25, // smtp
  37, // time
  42, // name
  43, // nicname
  53, // domain
  69, // tftp
  77, // priv-rjs
  79, // finger
  87, // ttylink
  95, // supdup
  101, // hostriame
  102, // iso-tsap
  103, // gppitnp
  104, // acr-nema
  109, // pop2
  110, // pop3
  111, // sunrpc
  113, // auth
  115, // sftp
  117, // uucp-path
  119, // nntp
  123, // ntp
  135, // epmap
  137, // netbios-ns
  139, // netbios-dgm
  143, // imap
  161, // snmp
  179, // bgp
  389, // ldap
  427, // svrloc
  465, // smtps
  512, // exec
  513, // login
  514, // shell
  515, // printer
  526, // tempo
  530, // courier
  531, // chat
  532, // netnews
  540, // uucp
  548, // afpovertcp
  554, // rtsp
  556, // remotefs
  563, // nntps
  587, // submission
  601, // syslog-conn
  636, // ldaps
  989, // ftps-data
  990, // ftps
  993, // imaps
  995, // pop3s
  1719, // h323gatestat
  1720, // h323hostcall
  1723, // pptp
  2049, // nfs
  3659, // apple-sasl
  4045, // npp
  4190, // sieve
  5060, // sip
  5061, // sips
  6000, // x11
  6566, // sane-port
  6665, // irc
  6666, // irc
  6667, // irc
  6668, // irc
  6669, // irc
  6679, // ircs
  6697, // ircs
  10080 // amanda
])

export const isFetchBadPort = (port: number): boolean => FETCH_BAD_PORTS.has(port)

/**
 * Start a service until it listens on a port Node's fetch can connect to.
 * A rejected instance stays open while the next one starts, so the OS cannot
 * immediately hand out the same blocked port again. Previous instances are
 * closed only after a usable replacement is listening.
 */
export async function startOnGoodPort<T>(
  start: () => Promise<T>,
  portOf: (value: T) => number,
  close: (value: T) => Promise<void>,
  isBadPort: (port: number) => boolean = isFetchBadPort
): Promise<T> {
  const rejected: T[] = []
  const closeRejected = async (): Promise<void> => {
    for (const value of rejected.splice(0)) {
      try {
        await close(value)
      } catch {
        /* cleanup of a rejected candidate is best effort */
      }
    }
  }
  try {
    while (true) {
      const candidate = await start()
      if (!isBadPort(portOf(candidate))) {
        await closeRejected()
        return candidate
      }
      rejected.push(candidate)
    }
  } catch (error) {
    await closeRejected()
    throw error
  }
}
