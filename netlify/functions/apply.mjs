// Receives an application from the /jobs page and submits it to the applicant tracking system.
// The API key lives only in the ASHBY_API_KEY environment variable and never reaches the browser.

const API = "https://api.ashbyhq.com";
const JOB_POSTING_ID = "85574e0a-b8f9-4575-8df0-d31386e8126c";
const FIELD_ROLE = "40626b29-6071-474d-9862-7ba35b343d0d"; // "Which role are you applying for?"
const FIELD_LINKEDIN = "02d8cad3-8ed3-4b01-9a99-4be607864698"; // "LinkedIn URL"
const MAX_BYTES = 4 * 1024 * 1024;
const FALLBACK = "admin@heartmindtalent.com";
const MAX_BODY = 6 * 1024 * 1024; // base64 of a 4 MB file plus the text fields

// Only the roles listed on /jobs are accepted. Keep in sync with the data-apply titles in jobs.html.
const ROLES = new Set([
  "Tabular Researcher",
  "Model Serving Engineer",
  "Applied AI Engineer (Rust)",
  "Forward Deployed Data Scientist",
  "Forward Deployed Full-Stack Engineer / Lead",
  "Forward Deployed Engineer",
  "Senior Software Engineer",
  "Head of AI",
  "Staff Founding Engineer",
  "Full-Stack Engineer",
  "Deployment Strategist",
  "Product Engineer / Backend Engineer",
  "Founding Operator",
  "Product Manager",
  "Product Engineer / Product Builder",
  "Product Engineer",
  "Product Designer",
  "Video Editor",
]);

// Requests must come from the site itself or one of its deploy previews.
const ALLOWED_ORIGIN = /^https:\/\/((www\.)?heartmindtalent\.com|deploy-preview-\d+--heartmindtalent\.netlify\.app)$/;

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

const fail = (status, message) => json(status, { ok: false, error: message });

// Second layer behind the platform rate limit: per-IP cap on submissions that reach the
// applicant tracking system, kept in memory per warm function instance.
const SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const SUBMIT_MAX = 5;
const recent = new Map();
function overLimit(ip) {
  const now = Date.now();
  const list = (recent.get(ip) || []).filter((t) => now - t < SUBMIT_WINDOW_MS);
  if (list.length >= SUBMIT_MAX) { recent.set(ip, list); return true; }
  list.push(now);
  recent.set(ip, list);
  if (recent.size > 5000) recent.clear();
  return false;
}

function fileKind(bytes, filename) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const head = bytes.subarray(0, 8);
  const isPdf = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46; // %PDF
  const isZip = head[0] === 0x50 && head[1] === 0x4b; // PK
  const isOle = head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0;
  if (ext === "pdf" && isPdf) return "application/pdf";
  if (ext === "docx" && isZip) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === "doc" && isOle) return "application/msword";
  return null;
}

async function ashby(path, payload) {
  const auth = "Basic " + Buffer.from(process.env.ASHBY_API_KEY + ":").toString("base64");
  const res = await fetch(API + "/" + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
}

export default async (req, context) => {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const origin = req.headers.get("origin") || "";
  if (!ALLOWED_ORIGIN.test(origin)) return fail(403, "Forbidden.");
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "Invalid request.");
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_BODY) return fail(413, "Your CV is larger than 4 MB. Please attach a smaller file.");
  if (!process.env.ASHBY_API_KEY) {
    console.error("apply: ASHBY_API_KEY is not configured");
    return fail(500, "The form is not available right now. Please email " + FALLBACK + ".");
  }

  let body;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return fail(413, "Your CV is larger than 4 MB. Please attach a smaller file.");
    body = JSON.parse(raw);
  } catch (_) { return fail(400, "Invalid request."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "Invalid request.");

  // Honeypot: real people never see or fill this field. Pretend it worked.
  if (typeof body.website === "string" && body.website.trim() !== "") return json(200, { ok: true });

  const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
  const name = clean(body.name, 200);
  const email = clean(body.email, 254);
  const role = clean(body.role, 150);
  let linkedin = clean(body.linkedin, 300);

  if (!name) return fail(400, "Please enter your name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, "Please enter a valid email address.");
  if (!ROLES.has(role)) return fail(400, "Something went wrong with the role. Please reload the page and try again.");
  if (linkedin) {
    if (!/^https?:\/\//i.test(linkedin)) linkedin = "https://" + linkedin;
    try { new URL(linkedin); } catch (_) { return fail(400, "That LinkedIn link doesn't look right. You can leave it blank."); }
  }

  const f = body.file;
  if (!f || typeof f.data !== "string" || typeof f.name !== "string") return fail(400, "Please attach your CV (PDF, DOC or DOCX).");
  const bytes = Buffer.from(f.data, "base64");
  if (f.data.length > MAX_BODY || !/^[A-Za-z0-9+/=]+$/.test(f.data)) return fail(400, "Please attach your CV again.");
  if (bytes.length === 0) return fail(400, "That file looks empty. Please attach your CV again.");
  if (bytes.length > MAX_BYTES) return fail(413, "Your CV is larger than 4 MB. Please attach a smaller file.");
  const filename = clean(f.name, 120).replace(/[^\w.\- ()]/g, "_") || "cv";
  const contentType = fileKind(bytes, filename);
  if (!contentType) return fail(400, "Please attach your CV as a PDF, DOC or DOCX file.");

  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "unknown";
  if (overLimit(ip)) return fail(429, "Too many applications from this connection. Please try again later, or email your CV to " + FALLBACK + ".");

  const generic = "Sorry, we couldn't send your application. Please try again, or email your CV to " + FALLBACK + ".";
  try {
    // 1. Presigned upload handle, 2. upload the file, 3. submit the form.
    const h = await ashby("file.createFileUploadHandle", {
      fileUploadContext: "ApplicationForm",
      filename,
      contentType,
      contentLength: bytes.length,
    });
    if (!h.data || !h.data.success) {
      console.error("apply: createFileUploadHandle failed", h.status, String(JSON.stringify(h.data && (h.data.errorInfo || h.data.errors))).slice(0, 300));
      return fail(502, generic);
    }
    const { url, fields, handle } = h.data.results;
    const fd = new FormData();
    fd.append("Content-Type", contentType);
    for (const [k, v] of Object.entries(fields || {})) fd.append(k, v);
    fd.append("file", new Blob([bytes], { type: contentType }), filename);
    const up = await fetch(url, { method: "POST", body: fd });
    if (!up.ok) {
      console.error("apply: file upload failed", up.status);
      return fail(502, generic);
    }

    const fieldSubmissions = [
      { path: "_systemfield_name", value: name },
      { path: "_systemfield_email", value: email },
      { path: "_systemfield_resume", value: handle },
      { path: FIELD_ROLE, value: role },
    ];
    if (linkedin) fieldSubmissions.push({ path: FIELD_LINKEDIN, value: linkedin });

    const s = await ashby("applicationForm.submit", {
      jobPostingId: JOB_POSTING_ID,
      applicationForm: { fieldSubmissions },
      utmData: { utm_source: "heartmindtalent.com", utm_campaign: role },
    });
    if (!s.data || !s.data.success) {
      console.error("apply: applicationForm.submit failed", s.status, String(JSON.stringify(s.data && (s.data.errorInfo || s.data.errors))).slice(0, 300));
      return fail(502, generic);
    }
    return json(200, { ok: true });
  } catch (err) {
    console.error("apply: unexpected error", err && err.message);
    return fail(502, generic);
  }
};

export const config = {
  path: "/api/apply",
  method: "POST",
  // Per-IP limit, enforced by Netlify before the function runs: 5 submissions a minute.
  rateLimit: { windowLimit: 5, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
