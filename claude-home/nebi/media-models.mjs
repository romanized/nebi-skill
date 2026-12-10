#!/usr/bin/env node
// Which generative-media model to pick today: the best by blind votes next to the newest released,
// read live so an agent never picks from memory. Free sources, no key:
//   - LMArena leaderboard dataset on Hugging Face (latest split; image, image edit, video kinds only)
//   - fal Platform API model list (sort=recent, status=active; every kind fal hosts, with release dates)
// Prices need a key: use the fal MCP's get_pricing / estimate_cost, or the provider's own connector.
// fal rate-limits keyless calls (429 after a few pages); with FAL_KEY in the environment or in
// ~/.agents/nebi/secrets/tools.env the list call is authenticated and the limit is higher.
//
//   node media-models.mjs <kind> [--top N] [--json]
//   kinds: image, image-edit, video, image-video, video-edit, 3d, image-3d, speech, audio, upscale
//
// Gotchas: LMArena names differ from fal endpoint ids (match by family, e.g. "Seedance 2.5"); its
// leaderboard is republished about weekly, so a model released yesterday is only in the fal list.
// fal's `date` is when the endpoint was added, not the model's own launch.

import fs from 'node:fs'
import os from 'node:os'

const KINDS = {
  image: { arena: 'text_to_image', fal: ['text-to-image'] },
  'image-edit': { arena: 'image_edit', fal: ['image-to-image'] },
  video: { arena: 'text_to_video', fal: ['text-to-video'] },
  'image-video': { arena: 'image_to_video', fal: ['image-to-video'] },
  'video-edit': { arena: 'video_edit', fal: ['video-to-video'] },
  '3d': { fal: ['text-to-3d', 'image-to-3d'] },
  'image-3d': { fal: ['image-to-3d'] },
  speech: { fal: ['text-to-speech'] },
  audio: { fal: ['text-to-audio'] },
  upscale: { fal: ['video-to-video', 'image-to-image'], match: /upscal|super.?resolution|\bv?sr\b|-sr\b/i }
}

const args = process.argv.slice(2)
const kind = args.find((a) => !a.startsWith('--'))
const top = Number(args[args.indexOf('--top') + 1]) || 10
const asJson = args.includes('--json')
if (!KINDS[kind]) {
  console.error(`usage: media-models.mjs <${Object.keys(KINDS).join('|')}> [--top N] [--json]`)
  process.exit(2)
}

function falKey () {
  if (process.env.FAL_KEY) return process.env.FAL_KEY
  try {
    const line = fs.readFileSync(`${os.homedir()}/.agents/nebi/secrets/tools.env`, 'utf8').match(/^(?:export )?FAL_KEY=["']?([^"'\n]+)/m)
    return line?.[1] ?? null
  } catch { return null }
}
const FAL_KEY = falKey()

async function getJson (url, retry = true) {
  const headers = FAL_KEY && url.startsWith('https://api.fal.ai/') ? { Authorization: `Key ${FAL_KEY}` } : {}
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) })
  if (response.status === 429 && retry) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    return getJson(url, false)
  }
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`)
  return response.json()
}

async function arena (config) {
  const url = `https://datasets-server.huggingface.co/rows?dataset=lmarena-ai/leaderboard-dataset&config=${config}&split=latest&offset=0&length=100`
  const rows = (await getJson(url)).rows.map((r) => r.row)
  const overall = rows.filter((r) => !r.category || r.category === 'overall')
  return (overall.length ? overall : rows).sort((a, b) => a.rank - b.rank).slice(0, top)
    .map((r) => ({ rank: r.rank, model: r.model_name, org: r.organization, rating: Math.round(r.rating), votes: r.vote_count, published: r.leaderboard_publish_date }))
}

async function falNewest (category, match) {
  const found = []
  let cursor = null
  for (let page = 0; page < (match ? 6 : 1) && found.length < top; page++) {
    const url = `https://api.fal.ai/v1/models?sort=recent&status=active&category=${category}&limit=100${cursor ? `&cursor=${cursor}` : ''}`
    const data = await getJson(url)
    for (const m of data.models) {
      const meta = m.metadata ?? {}
      if (match && !match.test(`${m.endpoint_id} ${meta.display_name} ${meta.description}`)) continue
      found.push({ endpoint: m.endpoint_id, name: meta.display_name, added: meta.date?.slice(0, 10), category })
    }
    if (!data.has_more) break
    cursor = data.next_cursor
  }
  return found
}

const spec = KINDS[kind]
const result = { kind, checked: new Date().toISOString().slice(0, 10), bestByVotes: null, newestOnFal: [] }
const errors = []
if (spec.arena) result.bestByVotes = await arena(spec.arena).catch((e) => { errors.push(`LMArena: ${e.message}`); return null })
for (const category of spec.fal) {
  result.newestOnFal.push(...await falNewest(category, spec.match).catch((e) => { errors.push(`fal ${category}: ${e.message}`); return [] }))
}
result.newestOnFal = result.newestOnFal.sort((a, b) => (b.added ?? '').localeCompare(a.added ?? '')).slice(0, top)
if (errors.length) result.errors = errors

if (asJson) {
  console.log(JSON.stringify(result, null, 2))
} else {
  if (result.bestByVotes) {
    console.log(`Best by blind votes (LMArena ${spec.arena}, published ${result.bestByVotes[0]?.published ?? '?'}):`)
    for (const r of result.bestByVotes) console.log(`  ${String(r.rank).padStart(2)}. ${r.model} (${r.org}) · ${r.rating} · ${r.votes} votes`)
  }
  console.log(`Newest active on fal (${spec.fal.join(', ')}${spec.match ? ', upscalers' : ''}):`)
  for (const m of result.newestOnFal) console.log(`  ${m.added}  ${m.endpoint}  (${m.name})`)
  for (const e of errors) console.log(`unavailable: ${e}`)
  console.log('Pick the best-ranked model that fits, or a newer one from the same family; price it with the fal MCP (get_pricing) before running.')
}
process.exit(errors.length && !result.bestByVotes && !result.newestOnFal.length ? 1 : 0)
