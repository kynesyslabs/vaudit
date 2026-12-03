import http from "node:http"
import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"
import { GRACE_DAYS, flagInactive, getMeta, openDb, sync } from "./indexer.js"

const RPC_URL = process.env.RPC_URL ?? "https://demosnode.discus.sh"
const PORT = Number(parseArgs({ options: { port: { type: "string" } } }).values.port ?? process.env.PORT ?? 3070)
const DB_PATH = process.env.DB_PATH ?? "audit.db"
const SYNC_INTERVAL_HOURS = Number(process.env.SYNC_INTERVAL_HOURS ?? 1)
const RETRY_MINUTES = 5

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.error("The port must be a whole number from 1 to 65535.")
    process.exit(1)
}
if (!(SYNC_INTERVAL_HOURS > 0)) {
    console.error("SYNC_INTERVAL_HOURS must be a positive number.")
    process.exit(1)
}

const db = openDb(DB_PATH)
const page = readFileSync(new URL("../public/index.html", import.meta.url), "utf8")

const DAY = /^\d{4}-\d{2}-\d{2}$/
const rate = (part, whole) => (whole ? part / whole : null)
// null: the staked set has not been read from the node yet.
const stakedOf = v => (v.staked === null ? null : !!v.staked)

function overview() {
    const validators = new Map(
        db.prepare("SELECT id, url, staked, first_block AS firstBlock FROM validators").all().map(v => [v.id, { ...v, staked: stakedOf(v), months: {} }]),
    )
    const rows = db.prepare(
        "SELECT substr(day, 1, 7) AS month, validator, sum(included) AS included, sum(eligible) AS eligible FROM daily GROUP BY month, validator",
    ).all()
    for (const r of rows) validators.get(r.validator).months[r.month] = rate(r.included, r.eligible)
    const span = db.prepare("SELECT min(day) AS firstDay, max(day) AS lastDay FROM days").get()
    return {
        network: RPC_URL,
        lastBlock: getMeta(db, "cursor") ?? 0,
        lastBlockTime: getMeta(db, "lastTs") ?? null,
        halted: getMeta(db, "halted") ?? null,
        offCommittee: getMeta(db, "offCommittee") ?? { count: 0, last: [] },
        stakedNeverIncluded: getMeta(db, "stakedNeverIncluded") ?? [],
        ...span,
        months: db.prepare("SELECT DISTINCT substr(day, 1, 7) AS month FROM days ORDER BY month").all().map(r => r.month),
        validators: [...validators.values()],
    }
}

function report(from, to) {
    const validators = new Map()
    const info = new Map(db.prepare("SELECT id, url, staked FROM validators").all().map(v => [v.id, v]))
    // The rule needs the days before the period to judge its first days.
    const rows = flagInactive(db.prepare(`SELECT * FROM daily WHERE day BETWEEN date(?, '-${GRACE_DAYS} days') AND ? ORDER BY day`).all(from, to))
    for (const r of rows.filter(r => r.day >= from)) {
        let v = validators.get(r.validator)
        if (!v) {
            const { url } = info.get(r.validator)
            v = { id: r.validator, url, staked: stakedOf(info.get(r.validator)), eligible: 0, included: 0, chosen: 0, signed: 0, days: {} }
            validators.set(r.validator, v)
        }
        for (const k of ["eligible", "included", "chosen", "signed"]) v[k] += r[k]
        v.days[r.day] = { eligible: r.eligible, included: r.included, chosen: r.chosen, signed: r.signed, inactive: r.inactive }
        v.inactive = r.inactive // rows come in day order, so this ends as the last day's flag
    }
    for (const v of validators.values()) {
        v.inclusionRate = rate(v.included, v.eligible)
        v.signingRate = rate(v.signed, v.chosen)
    }
    return {
        from,
        to,
        days: Object.fromEntries(db.prepare("SELECT day, blocks FROM days WHERE day BETWEEN ? AND ?").all(from, to).map(d => [d.day, d.blocks])),
        validators: [...validators.values()],
    }
}

/** The validators included in at least one block of a period, best inclusion rate first, for building an award call. */
function rates(from, to) {
    const { validators } = report(from, to)
    return {
        bucket: "validatorRewards",
        from,
        to,
        validators: validators
            .filter(v => v.included > 0)
            .sort((a, b) => b.inclusionRate - a.inclusionRate)
            .map(v => ({ address: v.id, url: v.url, inclusionRate: v.inclusionRate, signingRate: v.signingRate })),
    }
}

/** Sends a body, gzipped when the client takes it. Good answers may be reused for a minute; the data changes hourly. */
function send(req, res, status, type, body) {
    const gzip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")
    res.writeHead(status, {
        "content-type": type,
        "cache-control": status === 200 ? "public, max-age=60" : "no-store",
        vary: "accept-encoding",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
    })
    res.end(gzip ? gzipSync(body) : body)
}

http.createServer((req, res) => {
    const json = (res, status, body) => send(req, res, status, "application/json", JSON.stringify(body))
    try {
        const url = new URL(req.url, "http://localhost")
        if (req.method !== "GET") return json(res, 405, { error: "method not allowed" })
        if (url.pathname === "/" || /^\/validator\/0x[0-9a-f]{64}$/.test(url.pathname)) {
            // The page carries the overview, so it needs one request less to show.
            const boot = JSON.stringify(overview()).replace(/</g, "\\u003c")
            return send(req, res, 200, "text/html; charset=utf-8", page.replace("/*OVERVIEW*/null", () => boot))
        }
        if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" })

        if (url.pathname === "/api/overview") return json(res, 200, overview())
        if (url.pathname === "/api/report" || url.pathname === "/api/rates") {
            const month = url.searchParams.get("month")
            const from = month ? `${month}-01` : url.searchParams.get("from")
            const to = month ? `${month}-31` : url.searchParams.get("to")
            if (!DAY.test(from ?? "") || !DAY.test(to ?? "") || from > to) {
                return json(res, 400, { error: "give month=YYYY-MM, or from=YYYY-MM-DD and to=YYYY-MM-DD" })
            }
            return json(res, 200, url.pathname === "/api/rates" ? rates(from, to) : report(from, to))
        }
        json(res, 404, { error: "not found" })
    } catch (e) {
        console.error(e)
        json(res, 500, { error: "internal error" })
    }
}).listen(PORT, () => console.log(`DEMOS Validator Uptime of ${RPC_URL} on http://localhost:${PORT}`))

// Each run schedules the next one: a failed sync is tried again in a few minutes, not at the next interval.
async function run() {
    let wait = SYNC_INTERVAL_HOURS * 3600_000
    try {
        await sync(db, RPC_URL)
    } catch (e) {
        wait = Math.min(wait, RETRY_MINUTES * 60_000)
        console.error(`${new Date().toISOString()} sync failed, will retry in ${wait / 60_000} min: ${e.message}`)
    }
    setTimeout(run, wait)
}
run()
