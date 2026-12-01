import { DatabaseSync } from "node:sqlite"
import { PINNED, drawCommittee, normalise, poolOf, quorumThreshold, seedOf } from "./draw.js"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- staked is NULL until the staked set has been read from the node
CREATE TABLE IF NOT EXISTS validators (id TEXT PRIMARY KEY, url TEXT, first_block INTEGER NOT NULL, staked INTEGER);
CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, blocks INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS daily (
    day TEXT NOT NULL, validator TEXT NOT NULL,
    eligible INTEGER NOT NULL, included INTEGER NOT NULL, chosen INTEGER NOT NULL, signed INTEGER NOT NULL,
    PRIMARY KEY (day, validator)
) WITHOUT ROWID;`

export function openDb(path) {
    const db = new DatabaseSync(path)
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(SCHEMA)
    return db
}

export const getMeta = (db, key) => {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
    return row ? JSON.parse(row.value) : undefined
}
const setMeta = (db, key, value) =>
    db.prepare("INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value))

const FETCH_CONCURRENCY = 4
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function rpc(url, message, data = {}) {
    let lastError
    for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) await sleep(1000 * 2 ** attempt)
        try {
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ method: "nodeCall", params: [{ message, data, muid: "audit" }] }),
                signal: AbortSignal.timeout(60_000),
            })
            const body = await res.json()
            if (body.result === 200) return body.response
            lastError = new Error(`${message} answered ${body.result}: ${JSON.stringify(body.extra ?? body.response).slice(0, 200)}`)
        } catch (e) {
            lastError = e
        }
    }
    throw lastError
}

/**
 * Counts one block into `counters` and advances `state`. Returns false, with
 * nothing changed, when fewer than a quorum of the block's signers are in the
 * pool its committee is drawn from: the auditor's view of the chain is wrong
 * and counting on would record wrong data.
 *
 * A block signed by pool members outside the drawn committee is counted and
 * noted in `counters.off`. A chain without committeeBinding produces one when
 * committee members are offline and others step in; with it, none occur.
 */
export function evaluateBlock(state, block, counters) {
    const n = block.number
    // shortcut: the known validators are everyone a peerlist has named, and one stays eligible
    // after it exits. getValidators serves only today's staked set, so
    // it flags the report (markStaked) and does not filter this pool; filter here once the
    // node serves the staked set per block.
    const signers = new Set(Object.keys(block.validation_data?.signatures ?? {}).map(id => id.toLowerCase()))
    let committee
    if (state.tail[0].peerlist.length === 0) {
        // shortcut: a parent with no peerlist (block 0) draws from the staked set, which block
        // data does not carry, so that block's signers stand in for its committee; same upgrade.
        committee = [...signers]
    } else {
        const pool = poolOf(state.tail[0].peerlist, [...state.known.keys()], state.shardSize)
        const pins = state.unpinnedAt !== null && n >= state.unpinnedAt ? [] : PINNED
        committee = drawCommittee(seedOf(state.tail, state.genesisHash), pool, state.shardSize, pins)
        const quorum = Math.min(quorumThreshold(state.shardSize), committee.length)
        if (pool.filter(id => signers.has(id)).length < quorum) return false
        if (committee.filter(id => signers.has(id)).length < quorum) counters.off.push(n)
    }

    const peerlist = normalise(block.content?.peerlist ?? [])
    for (const id of peerlist) if (!state.known.has(id)) state.known.set(id, n)
    const included = new Set(peerlist)
    const chosen = new Set(committee)
    const day = new Date(block.content.timestamp * 1000).toISOString().slice(0, 10)
    counters.days.set(day, (counters.days.get(day) ?? 0) + 1)
    for (const id of state.known.keys()) {
        const key = `${day}|${id}`
        const c = counters.daily.get(key) ?? [0, 0, 0, 0]
        c[0]++
        if (included.has(id)) c[1]++
        if (chosen.has(id)) c[2]++
        if (chosen.has(id) && signers.has(id)) c[3]++
        counters.daily.set(key, c)
    }
    state.tail = [{ number: n, hash: block.hash, peerlist }, ...state.tail].slice(0, 3)
    state.cursor = n
    state.lastTs = block.content.timestamp
    return true
}

async function loadState(db, url) {
    const [block0] = await rpc(url, "getBlocks", { start: 0, limit: 1 })
    if (block0?.number !== 0) throw new Error("the node did not return block 0")
    const stored = getMeta(db, "genesisHash")
    if (stored && stored !== block0.hash) {
        throw new Error(`this database audits the chain with genesis ${stored}, but ${url} serves ${block0.hash}`)
    }
    if (!stored) {
        const genesis = JSON.parse(block0.content.extra.genesisData)
        db.exec("BEGIN")
        setMeta(db, "genesisHash", block0.hash)
        setMeta(db, "shardSize", genesis.properties.shardSize)
        setMeta(db, "unpinnedAt", genesis.forks?.unpinnedCommittee?.activationHeight ?? null)
        setMeta(db, "tail", [{ number: 0, hash: block0.hash, peerlist: [] }])
        setMeta(db, "cursor", 0)
        db.exec("COMMIT")
    }
    return {
        genesisHash: block0.hash,
        shardSize: getMeta(db, "shardSize"),
        unpinnedAt: getMeta(db, "unpinnedAt"),
        tail: getMeta(db, "tail"),
        cursor: getMeta(db, "cursor"),
        lastTs: getMeta(db, "lastTs") ?? null,
        known: new Map(db.prepare("SELECT id, first_block FROM validators").all().map(r => [r.id, r.first_block])),
    }
}

function commit(db, state, counters, halted) {
    db.exec("BEGIN")
    try {
        const day = db.prepare("INSERT INTO days VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET blocks = blocks + excluded.blocks")
        for (const [d, blocks] of counters.days) day.run(d, blocks)
        const daily = db.prepare(`INSERT INTO daily VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(day, validator) DO UPDATE SET
            eligible = eligible + excluded.eligible, included = included + excluded.included,
            chosen = chosen + excluded.chosen, signed = signed + excluded.signed`)
        for (const [key, c] of counters.daily) daily.run(...key.split("|"), ...c)
        const validator = db.prepare("INSERT OR IGNORE INTO validators (id, first_block) VALUES (?, ?)")
        for (const [id, first] of state.known) validator.run(id, first)
        setMeta(db, "tail", state.tail)
        setMeta(db, "cursor", state.cursor)
        if (state.lastTs !== null) setMeta(db, "lastTs", state.lastTs)
        if (halted) setMeta(db, "halted", halted)
        if (counters.off.length > 0) {
            const off = getMeta(db, "offCommittee") ?? { count: 0, last: [] }
            setMeta(db, "offCommittee", { count: off.count + counters.off.length, last: [...off.last, ...counters.off].slice(-10) })
        }
        db.exec("COMMIT")
    } catch (e) {
        db.exec("ROLLBACK")
        throw e
    }
}

async function refreshUrls(db, url) {
    const info = await (await fetch(new URL("/info", url), { signal: AbortSignal.timeout(20_000) })).json()
    const update = db.prepare("UPDATE validators SET url = ? WHERE id = ?")
    for (const peer of info.peerlist ?? []) {
        const address = peer?.connection?.string
        if (typeof peer?.identity === "string" && typeof address === "string" && address) {
            update.run(address.slice(0, 200), peer.identity.toLowerCase())
        }
    }
}

export const GRACE_DAYS = 7

/**
 * Flags each daily row `inactive` when the validator had no inclusion on that day and on the
 * GRACE_DAYS days with rows before it. `rows` must be ordered by day and start GRACE_DAYS
 * before the first day whose flag is used. It only looks back, so a flag never changes later.
 */
export function flagInactive(rows) {
    const run = new Map()
    for (const r of rows) {
        const zeroDays = r.included > 0 ? 0 : (run.get(r.validator) ?? 0) + 1
        run.set(r.validator, zeroDays)
        r.inactive = zeroDays > GRACE_DAYS
    }
    return rows
}

/**
 * Flags every known validator as staked or not from the node's getValidators reply, and
 * records the staked ones no peerlist has ever named. They are not added to `validators`:
 * that table is the pool the draw falls back to.
 */
export function markStaked(db, list) {
    // An empty or malformed reply would flag every validator as not staked.
    if (!Array.isArray(list) || list.length === 0) throw new Error("getValidators returned no validators")
    // shortcut: any entry with a stake counts, whatever its `status`; every entry seen so far
    // has status "2". Read `status` once an exited validator shows what the others mean.
    const staked = new Set()
    for (const v of list) {
        if (typeof v?.address === "string" && /^[1-9]\d*$/.test(String(v.stakedAmount))) staked.add(v.address.toLowerCase())
    }
    db.exec("BEGIN")
    try {
        const update = db.prepare("UPDATE validators SET staked = ? WHERE id = ?")
        const known = db.prepare("SELECT id FROM validators").all().map(r => r.id)
        for (const id of known) update.run(staked.has(id) ? 1 : 0, id)
        setMeta(db, "stakedNeverIncluded", [...staked].filter(id => !known.includes(id)).sort())
        db.exec("COMMIT")
    } catch (e) {
        db.exec("ROLLBACK")
        throw e
    }
}

/** Indexes every block after the stored cursor up to the node's head. */
export async function sync(db, url, log = console.log) {
    const halted = getMeta(db, "halted")
    if (halted) return log(`halted at block ${halted.block}: ${halted.reason}`)

    const state = await loadState(db, url)
    const head = await rpc(url, "getLastBlockNumber")
    let step = 100
    while (state.cursor < head) {
        // A few consecutive ranges at once: the first index of a long chain is mostly waiting on the node.
        const starts = []
        for (let s = state.cursor + step; starts.length < FETCH_CONCURRENCY; s += step) {
            starts.push(Math.min(s, head))
            if (s >= head) break
        }
        const replies = await Promise.all(starts.map(start => rpc(url, "getBlocks", { start, limit: step })))
        const blocks = [...new Map(replies.flat().map(b => [b.number, b])).values()]
            .filter(b => b.number > state.cursor)
            .sort((a, b) => a.number - b.number)
        if (blocks.length === 0) throw new Error(`no blocks after ${state.cursor}`)
        if (blocks[0].number !== state.cursor + 1) {
            // The node caps a reply below what was asked: ask for that many.
            if (replies[0].length >= step) throw new Error(`block ${state.cursor + 1} is missing from the node's reply`)
            step = replies[0].length
            continue
        }
        const counters = { days: new Map(), daily: new Map(), off: [] }
        let stop
        for (const block of blocks) {
            if (block.number !== state.cursor + 1) throw new Error(`block ${state.cursor + 1} is missing from the node's reply`)
            if (!evaluateBlock(state, block, counters)) {
                stop = { block: block.number, reason: "its signers are not in the pool its committee is drawn from" }
                break
            }
        }
        commit(db, state, counters, stop)
        if (stop) return log(`halted at block ${stop.block}: ${stop.reason}`)
        if (state.cursor % 5000 < blocks.length) log(`indexed up to block ${state.cursor} of ${head}`)
    }
    await refreshUrls(db, url).catch(e => log(`could not read validator URLs from /info: ${e.message}`))
    await rpc(url, "getValidators").then(list => markStaked(db, list)).catch(e => log(`could not check the staked set: ${e.message}`))
    log(`synced to block ${state.cursor}`)
}
