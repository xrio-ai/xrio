// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Schedule } from "effect"
import * as SocketCalls from "../src/SocketCalls.ts"
import {
  NodeWithoutFfi,
  type ProcessAccount,
  SocketCallsUnavailable,
  type TcpTableRow,
  type WindowsCalls,
  WindowsTcpState
} from "../src/SocketCalls.ts"
import { type ConnectionClosed, OwnerUnknown } from "../src/SocketOwners.ts"
import * as TcpTable from "../src/TcpTable.ts"
import { hasFfi } from "./FfiProcess.ts"
import { connectFromChild, connectFromHere, holdingServer, otherWindowsAccount } from "./LoopbackClients.ts"
import { checkAs } from "./OwnerCheckProcess.ts"

const ownAccount = "S-1-5-21-1004336348-1177238915-682003330-1001"
const otherAccount = "S-1-5-21-1004336348-1177238915-682003330-1002"
const relay = { host: "127.0.0.1", port: 36803 }
const client = (port: number) => ({ host: "127.0.0.1", port })

/** The row of the browser's end of a connection to the Relay from `port`, made by `pid` at `made`, established. */
const browserEnd = (port: number, pid: number, made = 1_000n): TcpTableRow => ({
  local: client(port),
  remote: relay,
  state: WindowsTcpState.established,
  pid,
  made
})

/** The row of the Engine's own end of a connection from `port`, made by this process, established. */
const engineEnd = (port: number): TcpTableRow => ({
  local: relay,
  remote: client(port),
  state: WindowsTcpState.established,
  pid: process.pid,
  made: 1_000n
})

/** The rows of both ends of a connection to the Relay from `port`, its client's made by `pid` at `made`. */
const connectionRows = (port: number, pid: number, made = 1_000n): ReadonlyArray<TcpTableRow> => [
  browserEnd(port, pid, made),
  engineEnd(port)
]

/**
 * Calls whose tables list `tables`' rows, or refuse when a family's are
 * undefined, and whose processes run as `accounts` says, started at time
 * 500 unless it says otherwise; with how many times each table was read.
 */
const standIn = (
  tables: { readonly IPv4?: ReadonlyArray<TcpTableRow> | undefined; readonly IPv6?: ReadonlyArray<TcpTableRow> },
  accounts: Readonly<Record<number, ProcessAccount | undefined>> = { 10: { account: ownAccount, started: 500n } }
) => {
  const reads = { IPv4: 0, IPv6: 0 }
  const calls: WindowsCalls = {
    connectionsOf: (family) => {
      reads[family] += 1
      return family in tables ? tables[family] : []
    },
    accountOf: (pid) => accounts[pid],
    ownAccount
  }
  return { calls, reads }
}

const makeOwners = (calls: WindowsCalls) =>
  Effect.map(TcpTable.makeOwners(undefined, Effect.succeed(calls)), ({ owners }) => owners)

describe("TcpTable.rowsOf", () => {
  it("matches a row by both its ends, in their order", () => {
    const held = browserEnd(50001, 10)
    const rows = [
      { ...held, remote: { host: "127.0.0.1", port: relay.port + 1 } },
      { ...held, local: { host: "127.0.0.2", port: 50001 } },
      engineEnd(50001),
      held
    ]
    assert.deepStrictEqual(TcpTable.rowsOf(rows, client(50001), relay), [held])
    assert.deepStrictEqual(TcpTable.rowsOf(rows, relay, client(50001)), [engineEnd(50001)])
    assert.deepStrictEqual(TcpTable.rowsOf(rows.slice(0, 2), client(50001), relay), [])
  })
})

// The calls stand in for Windows' own, the system's edge, which holds no
// decision of the check's; the tests in "TcpTable.makeOwners on Windows" below
// and in `SocketCalls.test.ts` run the same paths with the system's own
// answers. Each case names the behavior of Windows it copies and where it
// was observed, or says that it is a fallback for an answer not observed.
describe("TcpTable.makeOwners", () => {
  // The table names the process that made each socket, and its token its
  // account: "TcpTable.makeOwners on Windows", for this account and another.
  it.effect("finds the account of the process that made a socket, an IPv4 end asked for in IPv6 form too", () =>
    Effect.gen(function*() {
      const { calls } = standIn({ IPv4: [...connectionRows(50001, 10), ...connectionRows(50002, 11)] }, {
        10: { account: ownAccount, started: 500n },
        11: { account: otherAccount, started: 500n }
      })
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), ownAccount)
      assert.strictEqual(yield* owners.ownerOf({ host: "::ffff:127.0.0.1", port: 50001 }, relay), ownAccount)
      assert.strictEqual(yield* owners.ownerOf(client(50002), relay), otherAccount)
    }))

  // A socket of IPv6 connected to an IPv4 address is listed with IPv4 ends,
  // in one table or the other: "SocketCalls.windows on Windows".
  it.effect("reads the IPv6 table only for a socket the IPv4 one does not list", () =>
    Effect.gen(function*() {
      const { calls, reads } = standIn({ IPv4: connectionRows(50001, 10), IPv6: connectionRows(50002, 10) })
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), ownAccount)
      assert.deepStrictEqual(reads, { IPv4: 1, IPv6: 0 })
      assert.strictEqual(yield* owners.ownerOf(client(50002), relay), ownAccount)
      assert.deepStrictEqual(reads, { IPv4: 2, IPv6: 1 })
    }))

  // A fallback: no such row was observed.
  it.effect("cannot read the account of a socket neither table lists beside the Engine's end, and says so", () =>
    Effect.gen(function*() {
      for (const tables of [{ IPv4: [engineEnd(50001)] }, { IPv6: [engineEnd(50001)] }]) {
        const owners = yield* makeOwners(standIn(tables).calls)
        assert.deepStrictEqual(
          yield* Effect.flip(owners.ownerOf(client(50001), relay)),
          new OwnerUnknown({ reason: "the system's TCP tables do not list it" })
        )
      }
    }))

  // Ends in TIME_WAIT are listed with process 0 and no time, as observed on
  // Windows Server 2025; a reset leaves neither end listed, as "TcpTable.makeOwners
  // on Windows" shows.
  it.effect("says a connection was closed when its end is listed with no process holding it, or neither end is", () =>
    Effect.gen(function*() {
      const owners = yield* makeOwners(standIn({ IPv4: [browserEnd(50001, 0, 0n), browserEnd(50002, 10)] }).calls)
      assert.strictEqual((yield* Effect.flip(owners.ownerOf(client(50001), relay)))._tag, "ConnectionClosed")
      // A reset connection, its ends no longer listed.
      assert.strictEqual((yield* Effect.flip(owners.ownerOf(client(50003), relay)))._tag, "ConnectionClosed")
    }))

  // Windows lists both ends of a loopback connection, the Engine's own with
  // its process: "SocketCalls.windows on Windows".
  it.effect("takes a row by both its ends, and never the Engine's own end for the client's", () =>
    Effect.gen(function*() {
      const held = browserEnd(50001, 10)
      const owners = yield* makeOwners(
        standIn({
          IPv4: [
            { ...held, remote: { host: "127.0.0.1", port: relay.port + 1 } },
            { ...held, local: { host: "127.0.0.2", port: 50001 } },
            engineEnd(50001),
            ...connectionRows(50002, 10)
          ]
        }).calls
      )
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the system's TCP tables do not list it" })
      )
      assert.strictEqual(yield* owners.ownerOf(client(50002), relay), ownAccount)
    }))

  // Windows lists each end of a live connection once, the Engine's with its
  // own process: "SocketCalls.windows on Windows". A row of an earlier
  // connection with the same ends beside a live one, or an end listed as
  // another process's, is a case only a stand-in can give.
  it.effect("cannot tell a connection's socket when the tables list either end more than once, the Engine's own end not at all, or as another process's, and says so", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [ReadonlyArray<TcpTableRow>, string]> = [
        [
          [browserEnd(50001, 0, 0n), ...connectionRows(50001, 10)],
          "the system's TCP tables list more than one socket with its ends"
        ],
        [
          [...connectionRows(50001, 10), engineEnd(50001)],
          "the system's TCP tables list more than one socket of the Engine's with its ends"
        ],
        [[browserEnd(50001, 10)], "the system's TCP tables do not list the Engine's own end of it"],
        [
          [browserEnd(50001, 10), { ...engineEnd(50001), pid: process.pid + 1 }],
          "the system's TCP tables list the Engine's own end as another process's"
        ]
      ]
      for (const [rows, reason] of cases) {
        const owners = yield* makeOwners(standIn({ IPv4: rows, IPv6: [] }).calls)
        assert.deepStrictEqual(yield* Effect.flip(owners.ownerOf(client(50001), relay)), new OwnerUnknown({ reason }))
      }
    }))

  // A connecting client's socket is established, as "SocketCalls.windows on
  // Windows" reads one on Windows Server 2025, or has closed its own end, as
  // it does once it has shut its end for sending. The Relay holds its own end
  // unread and open until the check ends, so that end is established, or
  // waits for its own close once the client has closed. Any other state of
  // either is a case only a stand-in can give.
  it.effect("takes a row for a connection's only in a state a connecting client's socket is in, beside the Engine's end in a state of a connection being checked", () =>
    Effect.gen(function*() {
      const clientTaken: ReadonlyArray<number> = [
        WindowsTcpState.established,
        WindowsTcpState.finWait1,
        WindowsTcpState.finWait2
      ]
      const ownTaken: ReadonlyArray<number> = [WindowsTcpState.established, WindowsTcpState.closeWait]
      for (const state of Object.values(WindowsTcpState)) {
        const asClient = yield* makeOwners(
          standIn({ IPv4: [{ ...browserEnd(50001, 10), state }, engineEnd(50001)] }).calls
        )
        if (clientTaken.includes(state)) {
          assert.strictEqual(yield* asClient.ownerOf(client(50001), relay), ownAccount, `client ${state}`)
        } else {
          assert.deepStrictEqual(
            yield* Effect.flip(asClient.ownerOf(client(50001), relay)),
            new OwnerUnknown({ reason: "its socket is in a state no connecting client's socket is in" }),
            `client ${state}`
          )
        }
        const asOwn = yield* makeOwners(
          standIn({ IPv4: [browserEnd(50001, 10), { ...engineEnd(50001), state }] }).calls
        )
        if (ownTaken.includes(state)) {
          assert.strictEqual(yield* asOwn.ownerOf(client(50001), relay), ownAccount, `own ${state}`)
        } else {
          assert.deepStrictEqual(
            yield* Effect.flip(asOwn.ownerOf(client(50001), relay)),
            new OwnerUnknown({ reason: "the Engine's own end of it is in a state no connection being checked is in" }),
            `own ${state}`
          )
        }
      }
    }))

  // A process that has ended, which nothing holds open, can no longer be
  // opened, as observed on Windows Server 2025; "SocketCalls.windows on
  // Windows" reads no account for id 0, which no process has. An account
  // whose records are closed to the Engine is a fallback not observed.
  it.effect("cannot read the account of a socket whose maker has ended, or whose account is closed to it", () =>
    Effect.gen(function*() {
      const owners = yield* makeOwners(standIn({ IPv4: connectionRows(50001, 12) }).calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the process that made it has ended, or its account cannot be read" })
      )
    }))

  // The table goes on naming a socket's maker, with the time it made it, after
  // the maker ended and another process connected it: "SocketCalls.windows on
  // Windows". Windows gives a freed id to a new process, which no test can
  // bring about on demand.
  it.effect("takes no account from a process its maker's id names that started after the socket was made", () =>
    Effect.gen(function*() {
      // Process 10 made the socket at time 1,000; a process of the Engine's
      // account given its id once it ended started at 1,001, or within the
      // same count, at 1,000. Process 12 started a count before its socket.
      const { calls } = standIn({
        IPv4: [
          ...connectionRows(50001, 10, 1_000n),
          ...connectionRows(50002, 11, 1_000n),
          ...connectionRows(50003, 12, 1_000n)
        ]
      }, {
        10: { account: ownAccount, started: 1_001n },
        11: { account: ownAccount, started: 1_000n },
        12: { account: ownAccount, started: 999n }
      })
      const owners = yield* makeOwners(calls)
      for (const port of [50001, 50002]) {
        assert.deepStrictEqual(
          yield* Effect.flip(owners.ownerOf(client(port), relay)),
          new OwnerUnknown({ reason: "the process that made it has ended, and its id names a process started since" })
        )
      }
      assert.strictEqual(yield* owners.ownerOf(client(50003), relay), ownAccount)
    }))

  // A fallback: every row a process held had a time in the runs on Windows
  // Server 2025.
  it.effect("cannot read the account of a socket the table gives no time for", () =>
    Effect.gen(function*() {
      const owners = yield* makeOwners(standIn({ IPv4: connectionRows(50001, 10, 0n) }).calls)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the system's TCP table gives no time it was made" })
      )
    }))

  // A fallback for calls that fail or throw, which no run observed.
  it.effect("cannot read an account when a table cannot be read, or a call fails, and says why", () =>
    Effect.gen(function*() {
      const unread = yield* makeOwners(standIn({ IPv4: undefined }).calls)
      assert.deepStrictEqual(
        yield* Effect.flip(unread.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the system's IPv4 TCP table could not be read" })
      )
      const failing = yield* makeOwners({
        ...standIn({ IPv4: connectionRows(50001, 10) }).calls,
        accountOf: () => {
          throw new RangeError("out of range")
        }
      })
      assert.deepStrictEqual(
        yield* Effect.flip(failing.ownerOf(client(50001), relay)),
        new OwnerUnknown({ reason: "the system's records could not be read: RangeError: out of range" })
      )
    }))

  // Counts the calls, which only a stand-in can.
  it.effect("reads each table once for the lookups that asked before the read began", () =>
    Effect.gen(function*() {
      const { calls, reads } = standIn({ IPv4: connectionRows(50001, 10) })
      const owners = yield* makeOwners(calls)
      const lookups = Array.from({ length: 10 }, (_, index) =>
        Effect.result(owners.ownerOf(client(50001 + index), relay)))
      yield* Effect.all(lookups, { concurrency: "unbounded" })
      // All ten asked before the first read began, so it serves them all; the
      // nine the IPv4 table does not list share one read of the IPv6 table.
      assert.deepStrictEqual(reads, { IPv4: 1, IPv6: 1 })
    }))

  // A race only a stand-in can give: a connection accepted while the table is
  // being read, which that read cannot list. The calls are synchronous, as
  // Windows' are, so the read's own call starts the later lookup, and that
  // lookup asks before the call returns because `Effect.runFork` runs a fiber
  // at once up to its first wait; were it only scheduled, it would ask after
  // the read and pass even against a read that lets a lookup join it.
  it.effect("answers a lookup that asks while a read is under way only by a read that began after it", () =>
    Effect.gen(function*() {
      let ipv4Reads = 0
      let late: Fiber.Fiber<string | number, OwnerUnknown | ConnectionClosed> | undefined
      const later = connectionRows(50002, 10)
      const calls: WindowsCalls = {
        connectionsOf: (family) => {
          if (family === "IPv6") return []
          ipv4Reads += 1
          if (ipv4Reads > 1) return [...connectionRows(50001, 10), ...later]
          late = Effect.runFork(owners.ownerOf(client(50002), relay))
          return connectionRows(50001, 10)
        },
        accountOf: (pid) => pid === 10 ? { account: ownAccount, started: 500n } : undefined,
        ownAccount
      }
      const owners = yield* makeOwners(calls)
      assert.strictEqual(yield* owners.ownerOf(client(50001), relay), ownAccount)
      // Answered by the read under way, it would find neither end and take the
      // connection as closed.
      assert.strictEqual(yield* Fiber.join(late!), ownAccount)
      assert.strictEqual(ipv4Reads, 2)
    }))

  it.effect("checks for the account it is given, or else for the Engine's own", () =>
    Effect.gen(function*() {
      const { calls } = standIn({})
      assert.strictEqual((yield* TcpTable.makeOwners(undefined, Effect.succeed(calls))).account, ownAccount)
      assert.strictEqual((yield* TcpTable.makeOwners(otherAccount, Effect.succeed(calls))).account, otherAccount)
    }))

  // As when the IP Helper library cannot be opened.
  it.effect("cannot read an account when the system's libraries cannot be opened, and says why", () =>
    Effect.gen(function*() {
      const { account, owners } = yield* TcpTable.makeOwners(
        undefined,
        Effect.fail(new SocketCallsUnavailable({ reason: "iphlpapi.dll could not be opened" }))
      )
      assert.isUndefined(account)
      assert.deepStrictEqual(
        yield* Effect.flip(owners.ownerOf(client(50001), relay)),
        new OwnerUnknown({
          reason: "the system's TCP table or process records cannot be read: iphlpapi.dll could not be opened"
        })
      )
    }))

  // A Relay that cannot check a connection's user would serve no Session, so
  // it does not start, as the Relay's tests show.
  it.effect("fails on a Node without the calls", () =>
    Effect.gen(function*() {
      const missing = new NodeWithoutFfi({ system: "Windows", version: "v24.22.1" })
      assert.deepStrictEqual(yield* Effect.flip(TcpTable.makeOwners(undefined, Effect.fail(missing))), missing)
    }))
})

// The system's own answers, which only Windows gives.
describe.runIf(process.platform === "win32")("TcpTable.makeOwners on Windows", () => {
  const check = TcpTable.makeOwners(undefined, SocketCalls.windows())

  it.live("finds the account of a connection from this process, and from a process it started", () =>
    Effect.gen(function*() {
      const server = yield* holdingServer
      const relayEnd = { host: "127.0.0.1", port: server.port }
      const { account, owners } = yield* check
      const here = yield* connectFromHere(server.port)
      yield* server.acceptedFrom(here.localPort ?? 0)
      assert.strictEqual(yield* owners.ownerOf(client(here.localPort ?? 0), relayEnd), account)
      const child = yield* connectFromChild(server.port)
      yield* server.acceptedFrom(child.port)
      assert.strictEqual(yield* owners.ownerOf(client(child.port), relayEnd), account)
    }))

  it.live("says a connection was closed when its client reset it before its lookup", () =>
    Effect.gen(function*() {
      const server = yield* holdingServer
      const { owners } = yield* check
      const here = yield* connectFromHere(server.port)
      const port = here.localPort ?? 0
      yield* server.acceptedFrom(port)
      here.resetAndDestroy()
      const error = yield* Effect.flip(owners.ownerOf(client(port), { host: "127.0.0.1", port: server.port })).pipe(
        Effect.repeat({
          until: (failure) => failure._tag === "ConnectionClosed",
          schedule: Schedule.spaced("10 millis"),
          times: 100
        })
      )
      assert.strictEqual(error._tag, "ConnectionClosed")
    }))

  // The account a Windows test job makes to stand in for another user. Once
  // one is named, a case that cannot run as it fails rather than is skipped,
  // so that a job whose account is broken does not pass on fewer cases.
  const other = otherWindowsAccount

  it.live.runIf(other !== undefined)(
    "finds another account's connection to be that account's",
    () =>
      Effect.gen(function*() {
        const server = yield* holdingServer
        const { account, owners } = yield* check
        const connection = yield* connectFromChild(server.port, { user: other ?? "" })
        yield* server.acceptedFrom(connection.port)
        const found = yield* owners.ownerOf(client(connection.port), { host: "127.0.0.1", port: server.port })
        assert.match(String(found), /^S-1-5-21-/)
        assert.notStrictEqual(found, account)
      })
  )

  it.live.runIf(other !== undefined)(
    "run as another account, finds that account's connection and this one's apart",
    () =>
      Effect.gen(function*() {
        const { account } = yield* check
        const otherCheck = yield* checkAs(other ?? "")
        assert.notStrictEqual(otherCheck.user, account)
        yield* connectFromChild(otherCheck.port, { user: other ?? "" })
        assert.deepStrictEqual(yield* otherCheck.next, { _tag: "Found", user: otherCheck.user })
        yield* connectFromHere(otherCheck.port)
        // Whether another account may read this process's account depends on
        // how the process was started: on a hosted Windows runner, the check
        // found it in each of three runs started from PowerShell, and could
        // not read it in each of three started from Git for Windows' bash,
        // under which the Windows job runs its tests. Either way it must not
        // take this connection for its own account's: it names this account,
        // or refuses the connection as one whose account it cannot read.
        const ours = yield* otherCheck.next
        const notItsOwn: Array<typeof ours> = [
          { _tag: "Found", user: account ?? "" },
          { _tag: "OwnerUnknown", reason: "the process that made it has ended, or its account cannot be read" }
        ]
        assert.deepInclude(notItsOwn, ours)
      })
  )
})

describe("TcpTable.makeOwners without the IP Helper", () => {
  it.effect.runIf(hasFfi && process.platform === "win32")(
    "cannot read an account when the IP Helper cannot be opened, and says why",
    () =>
      Effect.gen(function*() {
        const { owners } = yield* TcpTable.makeOwners(undefined, SocketCalls.windows("C:\\nonexistent\\iphlpapi.dll"))
        const error = yield* Effect.flip(owners.ownerOf(client(50001), relay))
        assert.include(
          error._tag === "OwnerUnknown" ? error.reason : "",
          "the system's TCP table or process records cannot be read: C:\\nonexistent\\iphlpapi.dll could not be opened: "
        )
      })
  )

  it.effect.runIf(!hasFfi)("fails on a Node without node:ffi", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(TcpTable.makeOwners(undefined, SocketCalls.windows()))
      assert.strictEqual(error._tag, "NodeWithoutFfi")
      assert.strictEqual(error._tag === "NodeWithoutFfi" ? error.version : "", process.version)
    }))
})
