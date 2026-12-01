// Committee draw, copied from the node (consensus/v2/routines/getShard.ts,
// poolRules.ts, getCommonValidatorSeed.ts). It must stay identical to it.
import { createHash } from "node:crypto"
import Alea from "alea"

export const PINNED = [
    "0x24c664d9ef529f798e979357c6a7a01088226eefe05cfdb77fb42841f771e156",
    "0xc8bc5866fecf583bc1232f04fa54fd2c5a6f7c15b91c517ac60f468cdc0b8c82",
    "0xdad5ae081825bcf93353bb76157ae8368c33fee6fc0f692b85155bb37e4ae0ab",
]

export const quorumThreshold = shardSize => Math.floor((shardSize * 2) / 3) + 1

/** `parents`: the parent block and up to two before it, newest first. */
export function seedOf(parents, genesisHash) {
    const text = parents.map(b => `${b.hash}:${b.number}`).join("|") + `|genesis:${genesisHash}`
    return createHash("sha256").update(text).digest("hex")
}

export const normalise = ids =>
    [...new Set(ids.filter(id => typeof id === "string" && id).map(id => id.toLowerCase()))].sort()

function rankPool(seed, pool) {
    const random = Alea(seed)
    const available = [...pool]
    const ranked = []
    while (available.length > 0) {
        const index = Math.floor(random() * available.length)
        ranked.push(available[index])
        available.splice(index, 1)
    }
    return ranked
}

export function drawCommittee(seed, pool, shardSize, pins = PINNED) {
    const ranked = rankPool(seed, pool)
    const front = pins.filter(id => ranked.includes(id))
    return [...front, ...ranked.filter(id => !front.includes(id))].slice(0, shardSize)
}

/**
 * Pool the committee of the next block is drawn from: the parent's peerlist,
 * or every known validator when that peerlist is empty or below the quorum.
 */
export function poolOf(parentPeerlist, known, shardSize) {
    const pool = normalise(parentPeerlist)
    if (pool.length >= quorumThreshold(shardSize) || known.length <= pool.length) return pool
    return [...known].sort()
}
