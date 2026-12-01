import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { evaluateBlock, flagInactive, getMeta, markStaked, openDb } from "../src/indexer.js"
import { drawCommittee, normalise, poolOf, seedOf } from "../src/draw.js"

// Fifteen consecutive blocks of the Demos testnet, with the keys that signed each.
// The first three are only parents: twelve are checked.
const { genesisHash, shardSize, blocks } = JSON.parse(readFileSync(new URL("./blocks.fixture.json", import.meta.url)))
const tailOf = i => [blocks[i - 1], blocks[i - 2], blocks[i - 3]].map(b => ({ number: b.number, hash: b.hash, peerlist: normalise(b.content.peerlist) }))

test("the drawn committee is exactly the set that signed each real block", () => {
    for (let i = 3; i < blocks.length; i++) {
        const tail = tailOf(i)
        const committee = drawCommittee(seedOf(tail, genesisHash), poolOf(tail[0].peerlist, [], shardSize), shardSize)
        const signers = Object.keys(blocks[i].validation_data.signatures).map(id => id.toLowerCase())
        assert.deepEqual([...committee].sort(), signers.sort(), `block ${blocks[i].number}`)
    }
})

test("a block is counted per validator, noted when others sign for the committee, refused when outsiders do", () => {
    const state = { genesisHash, shardSize, unpinnedAt: null, tail: tailOf(3), known: new Map(), cursor: blocks[2].number, lastTs: null }
    const counters = { days: new Map(), daily: new Map(), off: [] }
    assert.equal(evaluateBlock(state, blocks[3], counters), true)
    assert.equal(state.cursor, blocks[3].number)
    const rows = [...counters.daily.values()]
    assert.equal(rows.length, normalise(blocks[3].content.peerlist).length)
    assert.equal(rows.filter(c => c[2]).length, shardSize)
    assert.ok(rows.every(c => c[0] === 1 && c[1] === 1 && c[3] <= c[2]))

    assert.deepEqual(counters.off, [])

    const forged = { ...blocks[4], validation_data: { signatures: { "0xnot-a-member": "0x" } } }
    assert.equal(evaluateBlock(state, forged, counters), false)
    assert.equal(state.cursor, blocks[3].number)

    // Seven pool members sign, but only six of them are in the drawn committee.
    const pool = normalise(blocks[3].content.peerlist)
    const committee = drawCommittee(seedOf(state.tail, genesisHash), pool, shardSize)
    const stepIn = [...committee.slice(0, 6), pool.find(id => !committee.includes(id))]
    const substituted = { ...blocks[4], validation_data: { signatures: Object.fromEntries(stepIn.map(id => [id, "0x"])) } }
    assert.equal(evaluateBlock(state, substituted, counters), true)
    assert.deepEqual(counters.off, [blocks[4].number])
})

test("validators are flagged against the node's staked set, and a bad reply changes nothing", () => {
    const db = openDb(":memory:")
    db.exec("INSERT INTO validators (id, first_block) VALUES ('0xaa', 1), ('0xbb', 2), ('0xcc', 3)")
    const flags = () => Object.fromEntries(db.prepare("SELECT id, staked FROM validators").all().map(r => [r.id, r.staked]))
    assert.deepEqual(flags(), { "0xaa": null, "0xbb": null, "0xcc": null })

    markStaked(db, [{ address: "0xAA", stakedAmount: "1000" }, { address: "0xcc", stakedAmount: "0" }, { address: "0xdd", stakedAmount: "5" }])
    assert.deepEqual(flags(), { "0xaa": 1, "0xbb": 0, "0xcc": 0 })
    assert.deepEqual(getMeta(db, "stakedNeverIncluded"), ["0xdd"])
    assert.equal(db.prepare("SELECT count(*) AS n FROM validators").get().n, 3)

    assert.throws(() => markStaked(db, []))
    assert.throws(() => markStaked(db, { error: "Unknown message" }))
    assert.deepEqual(flags(), { "0xaa": 1, "0xbb": 0, "0xcc": 0 })
})

test("a validator is inactive from its eighth day in a row without an inclusion, until it is included again", () => {
    const included = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]
    const rows = included.flatMap((n, i) => [
        { validator: "a", day: `2026-11-${String(i + 1).padStart(2, "0")}`, included: n },
        { validator: "b", day: `2026-11-${String(i + 1).padStart(2, "0")}`, included: 5 },
    ])
    flagInactive(rows)
    assert.deepEqual(rows.filter(r => r.validator === "a").map(r => r.inactive),
        [false, false, false, false, false, false, false, false, true, true, false, false])
    assert.ok(rows.filter(r => r.validator === "b").every(r => !r.inactive))
})
