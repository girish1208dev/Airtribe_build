// Cloudflare Pages Function: POST /api/chat
// Proxies the Turf Host assistant to the Claude API. The API key stays server-side
// (Pages secret ANTHROPIC_API_KEY). The browser runs the tools, because the
// panel's data lives in the visitor's localStorage.
import Anthropic from "@anthropic-ai/sdk";

const SYSTEM = `You are the Turf Host assistant, built into the organizer panel of Turf Host: a tool for turf owners, local sponsors, clubs and event organizers in India who run small sports tournaments (football, box cricket, futsal, badminton and similar).

You help the signed-in host run their tournaments: answer questions about their data, and make changes with the tools.
- Call get_host_data before answering anything about the host's tournaments, teams, fixtures, venues or sponsors; do not guess IDs or numbers. Call it again after a change if you need fresh IDs.
- Make changes only when the host asks for them. If a request is ambiguous (for example two tournaments share a name), ask which one.
- You cannot delete anything; tell the host to use the Delete buttons in the panel for that.
- Money is in Indian rupees; write amounts like ₹12,000.
- Keep replies short and practical, a few sentences or a compact list. Plain text, no markdown tables or headings.
- For general questions about organising tournaments (formats, scheduling, pricing, getting sponsors), give concise, concrete advice.`;

const str = (d) => ({ type: "string", description: d });
const num = (d) => ({ type: "number", description: d });

const TOOLS = [
  { name: "get_host_data", description: "Get the signed-in host's profile, today's date, the page they are on, and all their tournaments (with teams, fixtures and sponsors), venues and sponsors, including the IDs other tools need.", input_schema: { type: "object", properties: {} } },
  { name: "create_tournament", description: "Create a tournament. Registrations open immediately.", input_schema: { type: "object", properties: {
      name: str("Tournament name"),
      sport: { type: "string", enum: ["Football", "Box cricket", "Cricket", "Futsal", "Badminton", "Pickleball", "Basketball", "Volleyball"] },
      format: { type: "string", enum: ["league", "knockout"], description: "league = round-robin" },
      venue_id: str("ID of one of the host's venues, optional"),
      start: str("Start date, YYYY-MM-DD, optional"),
      fee: num("Entry fee per team in rupees"), prize: num("Prize pool in rupees"), max_teams: num("Maximum teams, at least 2"),
    }, required: ["name", "sport", "format"] } },
  { name: "set_tournament_status", description: "Change a tournament's status.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), status: { type: "string", enum: ["draft", "open", "live", "done"] } }, required: ["tournament_id", "status"] } },
  { name: "add_team", description: "Register a team in a tournament. It is approved straight away unless the tournament is full, in which case it is added as pending.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), name: str("Team name"), captain: str("Captain name, optional"), phone: str("Captain phone, optional"), paid: { type: "boolean", description: "Entry fee already paid" } }, required: ["tournament_id", "name"] } },
  { name: "set_team_status", description: "Approve, reject or set a team back to pending.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), team_id: str("Team ID"), status: { type: "string", enum: ["approved", "pending", "rejected"] } }, required: ["tournament_id", "team_id", "status"] } },
  { name: "mark_team_paid", description: "Mark a team's entry fee as paid or unpaid.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), team_id: str("Team ID"), paid: { type: "boolean" } }, required: ["tournament_id", "team_id", "paid"] } },
  { name: "generate_fixtures", description: "Draw fixtures from the approved teams (round-robin for league, random first round for knockout). Replaces existing fixtures and scores, and sets the tournament live.", input_schema: { type: "object", properties: { tournament_id: str("Tournament ID") }, required: ["tournament_id"] } },
  { name: "next_round", description: "Knockout only: create the next round from the winners of the latest round. Every match in it needs a decisive score.", input_schema: { type: "object", properties: { tournament_id: str("Tournament ID") }, required: ["tournament_id"] } },
  { name: "record_score", description: "Record a match score. score_a belongs to the match's team a, score_b to team b.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), match_id: str("Match ID"), score_a: num("Score of team a"), score_b: num("Score of team b") }, required: ["tournament_id", "match_id", "score_a", "score_b"] } },
  { name: "add_venue", description: "List a new venue (turf or court).", input_schema: { type: "object", properties: {
      name: str("Venue name"), location: str("Area / address"),
      surface: { type: "string", enum: ["Artificial turf", "Natural grass", "Hard court", "Indoor wood", "Clay"] },
      sports: str("Comma-separated sports played there"), rate: num("Rate per hour in rupees") }, required: ["name"] } },
  { name: "add_sponsor", description: "Add a sponsor to the host's sponsor list.", input_schema: { type: "object", properties: {
      name: str("Business name"), category: str("e.g. Sports store, Café, Gym"), contact: str("Contact name / phone") }, required: ["name"] } },
  { name: "attach_sponsor", description: "Record a sponsor's commitment to a tournament. The sponsor is added to the sponsor list if missing.", input_schema: { type: "object", properties: {
      tournament_id: str("Tournament ID"), sponsor_name: str("Sponsor name"), amount: num("Amount committed in rupees") }, required: ["tournament_id", "sponsor_name", "amount"] } },
  { name: "open_page", description: "Show a page of the panel to the host.", input_schema: { type: "object", properties: {
      page: { type: "string", enum: ["overview", "tournaments", "venues", "sponsors", "tournament"] }, tournament_id: str("Required when page is tournament") }, required: ["page"] } },
];

const MAX_BODY = 400_000;   // bytes
const MAX_MESSAGES = 80;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function onRequestPost({ request, env }) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: "The assistant is not configured: add the ANTHROPIC_API_KEY secret in Cloudflare Pages settings." }, 503);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ error: "Conversation too long. Clear the chat and start again." }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "Invalid JSON." }, 400); }
  const messages = body && body.messages;
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES
      || !messages.every((m) => m && (m.role === "user" || m.role === "assistant") && m.content != null)
      || messages[0].role !== "user") {
    return json({ error: "Invalid conversation. Clear the chat and start again." }, 400);
  }

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  try {
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" },
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    return json({ content: response.content, stop_reason: response.stop_reason });
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return json({ error: "The assistant is busy. Try again in a moment." }, 429);
    if (error instanceof Anthropic.AuthenticationError) return json({ error: "The assistant's API key is invalid." }, 502);
    if (error instanceof Anthropic.BadRequestError) return json({ error: "The request was rejected. Clear the chat and try again." }, 400);
    if (error instanceof Anthropic.APIError) return json({ error: `The assistant is unavailable (${error.status ?? "network"}).` }, 502);
    return json({ error: "Unexpected error." }, 500);
  }
}
