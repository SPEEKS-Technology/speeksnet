// file-upload — the one door for files the browser puts in Storage.
// (2026-12-05 security review.)
//
//   POST  + x-user-pin, x-bucket, x-path, Content-Type   body = the file
//   →     { url, path }   the public URL, same shape the browser built before
//
// WHY: the browser used to upload straight to Storage with the anon key, and
// the buckets carried policies letting `anon` (anyone holding the public key,
// which is in speeks.js and was in a public repo) INSERT into ann-docs and
// audit-photos and INSERT/UPDATE picture-guide — i.e. anyone could overwrite
// the Picture Guide's photos or put any file on our storage domain. Migration
// 0231 drops those policies; uploads now come here, which checks the PIN.
//
// Rules:
//   - a real person's PIN (users), never a test account — a test session
//     already refuses every upload in the browser, this makes it so on the
//     server too;
//   - only the three buckets the site uploads to (BUCKETS);
//   - the path is one flat file name made of safe characters, as the browser
//     already builds it — no folders, no "..";
//   - 25 MB cap, the Picture Guide's own limit and above anything the others
//     send.
//
// Files are still served from the PUBLIC bucket URL, so every link already in
// an announcement, audit or guide keeps working unchanged.
//
// DEPLOY ORDER: this function first (nothing calls it yet), then the front
// end that uses it goes live, then 0231. Deployed with verify_jwt off like
// every other function here — the PIN is the check.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-user-pin, x-bucket, x-path",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const BUCKETS = ["ann-docs", "audit-photos", "picture-guide"];
const MAX_BYTES = 25 * 1024 * 1024;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const pin = (req.headers.get("x-user-pin") || "").trim();
  if (!/^\d{4}$/.test(pin)) return json({ error: "Sign in again — your session has no PIN." }, 401);
  const { data: u } = await sb.from("users").select("name").eq("pin", pin).limit(1).maybeSingle();
  if (!u) return json({ error: "That PIN isn't recognised." }, 401);

  const bucket = req.headers.get("x-bucket") || "";
  if (!BUCKETS.includes(bucket)) return json({ error: "Unknown bucket" }, 400);
  const path = req.headers.get("x-path") || "";
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(path) || path.includes("..")) return json({ error: "Bad file name" }, 400);

  const len = Number(req.headers.get("content-length") || "0");
  if (len > MAX_BYTES) return json({ error: "That file is over 25MB." }, 413);
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.byteLength === 0) return json({ error: "Empty file" }, 400);
  if (body.byteLength > MAX_BYTES) return json({ error: "That file is over 25MB." }, 413);

  const contentType = req.headers.get("content-type") || "application/octet-stream";
  const { error } = await sb.storage.from(bucket).upload(path, body, { contentType, upsert: true });
  if (error) return json({ error: error.message }, 500);

  const url = `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/${bucket}/${path}`;
  return json({ url, path });
});
