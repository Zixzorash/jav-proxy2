const M3U_URL = "https://raw.githubusercontent.com/Zixzorash/IPTV/refs/heads/AV-JAPANESE/JAV_BACKUP.m3u";
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

export default {
  async fetch(request, env, ctx) {
    // อ่านค่าจาก Environment Variables ใน wrangler.toml (มีค่าสำรองกัน Error)
    const secretKey = env.SECRET_KEY || "JAV-TH_BY_IDOL-CHAMP_2530";
    const workerNodes = env.WORKER_NODES
      ? env.WORKER_NODES.split(",").map(u => u.trim()).filter(Boolean)
      : [];

    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    // =========================================================================
    // ส่วนที่ 1: ระบบ Stremio / Nuvio / Anantplay Addon
    // =========================================================================
    if (
      path === "/manifest.json" ||
      path.startsWith("/catalog/") ||
      path.startsWith("/meta/") ||
      path.startsWith("/stream/")
    ) {
      return handleStremioAddon(url, path, secretKey, workerNodes);
    }

    // =========================================================================
    // ส่วนที่ 2: ระบบ Proxy (รองรับ Multi-Worker, Header Forwarding, Gofile Cache)
    // =========================================================================
    if (url.pathname !== "/proxy") {
      return new Response("OK - Worker Active");
    }

    if (url.searchParams.get("key") !== secretKey) {
      return new Response("Forbidden", { status: 403 });
    }

    const rawTarget = url.searchParams.get("url");
    if (!rawTarget) {
      return new Response("Missing url", { status: 400 });
    }

    // 1. แยก URL หลักออกจากส่วน Header ที่คั่นด้วย | (เช่น |Referer=...&User-Agent=...&Cookie=...)
    let [targetUrl, pipePart] = rawTarget.split("|");
    let customReferer = "";
    let customUserAgent = "";
    let customCookie = "";

    if (pipePart) {
      const pairs = pipePart.split("&");
      for (const pair of pairs) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx > -1) {
          const k = pair.substring(0, eqIdx).trim().toLowerCase();
          const v = pair.substring(eqIdx + 1).trim();
          if (k === "referer" || k === "referrer") customReferer = v;
          else if (k === "user-agent") customUserAgent = v;
          else if (k === "cookie") customCookie = v;
        }
      }
    }

    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch (e) {
      return new Response("Invalid target URL", { status: 400 });
    }

    const targetOrigin = parsedTarget.origin;
    const finalUA = customUserAgent || DEFAULT_UA;
    const upstreamHeaders = new Headers();

    upstreamHeaders.set("User-Agent", finalUA);
    upstreamHeaders.set("Accept", "*/*");

    // 2. เงื่อนไขสำหรับ Gofile.io (ใช้ระบบ Cache Token เพื่อความเร็วและลด Rate Limit)
    if (targetUrl.includes("gofile.io")) {
      upstreamHeaders.set("Referer", customReferer || "https://gofile.io");
      upstreamHeaders.set("Origin", "https://gofile.io");

      if (!customCookie) {
        const cachedToken = await getGofileToken(finalUA, ctx);
        if (cachedToken) {
          customCookie = `accountToken=${cachedToken}`;
        }
      }

      if (customCookie) {
        upstreamHeaders.set("Cookie", customCookie);
      }
    }
    // 3. เงื่อนไขสำหรับ Pixeldrain และเว็บอื่นๆ
    else if (!targetUrl.includes("pixeldrain")) {
      upstreamHeaders.set("Referer", customReferer || targetOrigin + "/");
      upstreamHeaders.set("Origin", targetOrigin);
      if (customCookie) {
        upstreamHeaders.set("Cookie", customCookie);
      }
    }

    // รองรับการกรอวิดีโอ (HTTP Range Requests)
    const range = request.headers.get("Range");
    if (range) {
      upstreamHeaders.set("Range", range);
    }

    let upstream = await fetch(targetUrl, {
      method: "GET",
      headers: upstreamHeaders,
      redirect: "follow"
    });

    // หาก Gofile คืนค่า 401/403 (Token หมดอายุ) ให้ล้างแคชและขอ Token ใหม่ทันที 1 ครั้ง
    if (targetUrl.includes("gofile.io") && (upstream.status === 401 || upstream.status === 403)) {
      const freshToken = await getGofileToken(finalUA, ctx, true);
      if (freshToken) {
        upstreamHeaders.set("Cookie", `accountToken=${freshToken}`);
        upstream = await fetch(targetUrl, {
          method: "GET",
          headers: upstreamHeaders,
          redirect: "follow"
        });
      }
    }

    const contentType = upstream.headers.get("content-type") || "";

    // ===== Rewrite M3U8 พร้อมส่งต่อ Header และกระจายโหลด Multi-Worker =====
    if (
      contentType.includes("application/vnd.apple.mpegurl") ||
      contentType.includes("application/x-mpegURL") ||
      targetUrl.includes(".m3u8")
    ) {
      let text = await upstream.text();
      const base = targetUrl.substring(0, targetUrl.lastIndexOf("/") + 1);

      // สร้างชุด Header เดิมเพื่อส่งต่อไปยังไฟล์ .m3u8 ย่อย และไฟล์ .ts/.m4s
      const forwardParams = [];
      if (customUserAgent) forwardParams.push(`User-Agent=${customUserAgent}`);
      if (customReferer) forwardParams.push(`Referer=${customReferer}`);
      if (customCookie) forwardParams.push(`Cookie=${customCookie}`);
      const pipeSuffix = forwardParams.length > 0 ? `|${forwardParams.join("&")}` : "";

      const buildProxySegmentUrl = (segmentRawUrl) => {
        const nodeBase = getBalancedWorker(url.origin, workerNodes);
        const fullTarget = `${segmentRawUrl}${pipeSuffix}`;
        return `${nodeBase}/proxy?key=${secretKey}&url=${encodeURIComponent(fullTarget)}`;
      };

      // เขียนทับ URI="..." ในแท็ก #EXT-X-KEY หรือ #EXT-X-MEDIA (เช่นไฟล์ซับ/เสียงแยก)
      text = text.replace(/URI="([^"]+)"/g, (match, uri) => {
        const absUri = uri.startsWith("http") ? uri : new URL(uri, base).href;
        return `URI="${buildProxySegmentUrl(absUri)}"`;
      });

      // เขียนทับบรรทัดลิงก์วิดีโอเซกเมนต์ (.ts / .m4s / sub-playlist.m3u8)
      text = text.replace(/^(?!#)(.+)$/gm, line => {
        line = line.trim();
        if (!line) return line;
        const absUrl = line.startsWith("http") ? line : new URL(line, base).href;
        return buildProxySegmentUrl(absUrl);
      });

      return new Response(text, {
        status: upstream.status,
        headers: {
          ...corsHeaders(),
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "public, max-age=60"
        }
      });
    }

    // ===== ส่งข้อมูลสตรีม MP4 / TS / M4S / KEY กลับไปยัง Player =====
    const responseHeaders = new Headers(upstream.headers);

    responseHeaders.set("Access-Control-Allow-Origin", "*");
    responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    responseHeaders.set("Access-Control-Allow-Headers", "Range, Content-Type");
    responseHeaders.set(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges"
    );
    responseHeaders.set("Accept-Ranges", "bytes");

    if (
      !responseHeaders.get("Content-Type") ||
      responseHeaders.get("Content-Type").includes("text/html")
    ) {
      responseHeaders.set("Content-Type", "video/mp4");
    }

    responseHeaders.set("Cache-Control", "public, max-age=3600");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  }
};

// =============================================================================
// ระบบจัดการ Cache Token ของ Gofile (ลดการยิง API ซ้ำ & รองรับการกรอวิดีโอ)
// =============================================================================
async function getGofileToken(userAgent, ctx, forceRefresh = false) {
  const cache = caches.default;
  const cacheUrl = new Request("https://internal-cache.local");

  if (!forceRefresh) {
    const cachedRes = await cache.match(cacheUrl);
    if (cachedRes) {
      const token = await cachedRes.text();
      if (token) return token;
    }
  }

  try {
    const accRes = await fetch("https://gofile.io", {
      method: "POST",
      headers: { "User-Agent": userAgent }
    });
    const accData = await accRes.json();
    if (accData.status === "ok" && accData.data?.token) {
      const newToken = accData.data.token;
      const responseToCache = new Response(newToken, {
        headers: { "Cache-Control": "public, max-age=7200" } // แคชไว้นาน 2 ชั่วโมง
      });
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(cache.put(cacheUrl, responseToCache));
      } else {
        await cache.put(cacheUrl, responseToCache);
      }
      return newToken;
    }
  } catch (e) {}

  return null;
}

// =============================================================================
// ระบบสุ่มเลือก Worker Node สำหรับ Multi-Worker Load Balance
// =============================================================================
function getBalancedWorker(fallbackOrigin, workerNodes) {
  if (!workerNodes || workerNodes.length === 0) {
    return fallbackOrigin;
  }
  const randomIndex = Math.floor(Math.random() * workerNodes.length);
  return workerNodes[randomIndex].replace(/\/$/, "");
}

// =============================================================================
// ระบบ Stremio / Nuvio / Anantplay Addon
// =============================================================================
async function handleStremioAddon(url, path, secretKey, workerNodes) {
  const jsonHeaders = {
    ...corsHeaders(),
    "Content-Type": "application/json; charset=utf-8"
  };

  try {
    // 1. Manifest
    if (path === "/manifest.json") {
      const items = await getParsedM3U();
      const genres = [...new Set(items.map(i => i.group).filter(Boolean))].sort();
      const manifest = {
        id: "org.zixzorash.jav.vod",
        version: "1.1.0",
        name: "JAV-TH VOD (Private)",
        description: "VOD M3U Addon พร้อมซับไทย, Multi-Worker และระบบ Proxy",
        logo: "https://iili.io",
        resources: ["catalog", "meta", "stream"],
        types: ["movie"],
        catalogs: [
          {
            type: "movie",
            id: "jav_th_catalog",
            name: "JAV ซับไทย",
            extra: [
              { name: "genre", options: genres, isRequired: false },
              { name: "search", isRequired: false },
              { name: "skip", isRequired: false }
            ]
          }
        ],
        idPrefixes: ["jav_"]
      };
      return new Response(JSON.stringify(manifest, null, 2), { headers: jsonHeaders });
    }

    // 2. Catalog
    if (path.startsWith("/catalog/movie/jav_th_catalog")) {
      const items = await getParsedM3U();
      let filtered = items;
      let skip = 0;

      const extraMatch = path.match(/jav_th_catalog\/(.+)\.json$/);
      if (extraMatch) {
        const params = new URLSearchParams(extraMatch[1]);
        const genre = params.get("genre");
        const search = params.get("search");
        if (params.get("skip")) skip = parseInt(params.get("skip"), 10) || 0;

        if (genre) {
          filtered = filtered.filter(i => i.group.toLowerCase() === genre.toLowerCase());
        }
        if (search) {
          const q = search.toLowerCase();
          filtered = filtered.filter(
            i => i.name.toLowerCase().includes(q) || i.group.toLowerCase().includes(q)
          );
        }
      }

      const paged = filtered.slice(skip, skip + 100);
      const metas = paged.map(item => ({
        id: item.id,
        type: "movie",
        name: item.name,
        poster: item.logo,
        posterShape: "landscape",
        genres: [item.group],
        description: `นักแสดง / หมวดหมู่: ${item.group}`
      }));

      return new Response(JSON.stringify({ metas }), { headers: jsonHeaders });
    }

    // 3. Meta
    if (path.startsWith("/meta/movie/jav_")) {
      const idMatch = path.match(/\/meta\/movie\/(jav_\d+)\.json$/);
      if (!idMatch) return new Response(JSON.stringify({ meta: null }), { headers: jsonHeaders });

      const items = await getParsedM3U();
      const item = items.find(i => i.id === idMatch[1]);
      if (!item) return new Response(JSON.stringify({ meta: null }), { headers: jsonHeaders });

      const meta = {
        id: item.id,
        type: "movie",
        name: item.name,
        poster: item.logo,
        background: item.logo,
        posterShape: "landscape",
        genres: [item.group],
        description: `รหัสเรื่อง: ${item.name}\nหมวดหมู่/นักแสดง: ${item.group}\nจำนวนลิงก์สำรอง: ${item.urls.length} ลิงก์`
      };

      return new Response(JSON.stringify({ meta }), { headers: jsonHeaders });
    }

    // 4. Stream
    if (path.startsWith("/stream/movie/jav_")) {
      const idMatch = path.match(/\/stream\/movie\/(jav_\d+)\.json$/);
      if (!idMatch) return new Response(JSON.stringify({ streams: [] }), { headers: jsonHeaders });

      const items = await getParsedM3U();
      const item = items.find(i => i.id === idMatch[1]);
      if (!item) return new Response(JSON.stringify({ streams: [] }), { headers: jsonHeaders });

      const streams = [];
      const subtitles = item.subtitle
        ? [{ id: "th_sub", url: item.subtitle, lang: "tha" }]
        : [];

      item.urls.forEach((rawUrl, index) => {
        const cleanUrl = rawUrl.trim();
        let hostLabel = `Server ${index + 1}`;
        try {
          const u = new URL(cleanUrl);
          if (u.hostname.includes("googleusercontent")) hostLabel = "Google Video";
          else if (u.hostname.includes("sajikacash")) hostLabel = "Sajika CDN";
          else if (u.hostname.includes("b-cdn")) hostLabel = "Bunny CDN";
          else if (u.hostname.includes("r2.dev")) hostLabel = "Cloudflare R2";
          else if (u.hostname.includes("gofile.io")) hostLabel = "Gofile.io";
          else hostLabel = u.hostname;
        } catch (_) {}

        // สร้างพารามิเตอร์คั่นด้วย | เพื่อส่งต่อ Header ไปยัง Proxy
        const pipeHeaders = [];
        if (item.userAgent) pipeHeaders.push(`User-Agent=${item.userAgent}`);
        if (item.referrer) pipeHeaders.push(`Referer=${item.referrer}`);
        const targetWithPipe = pipeHeaders.length > 0
          ? `${cleanUrl}|${pipeHeaders.join("&")}`
          : cleanUrl;

        // สุ่มเลือก Worker Node จาก WORKER_NODES
        const workerBase = getBalancedWorker(url.origin, workerNodes);
        const proxyUrl = `${workerBase}/proxy?key=${secretKey}&url=${encodeURIComponent(targetWithPipe)}`;

        streams.push({
          name: `🛡️ Proxy #${index + 1}`,
          title: `${hostLabel} (ผ่าน Proxy)${item.subtitle ? " [มีซับไทย]" : ""}`,
          url: proxyUrl,
          subtitles,
          behaviorHints: {
            notWebReady: true
          }
        });

        // ตัวเลือกเล่นลิงก์ตรง
        streams.push({
          name: `⚡ Direct #${index + 1}`,
          title: `${hostLabel} (ลิงก์ตรง)${item.subtitle ? " [มีซับไทย]" : ""}`,
          url: cleanUrl,
          subtitles,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: {
              request: {
                "User-Agent": item.userAgent || DEFAULT_UA,
                ...(item.referrer ? { "Referer": item.referrer } : {})
              }
            }
          }
        });
      });

      return new Response(JSON.stringify({ streams }), { headers: jsonHeaders });
    }

    return new Response(JSON.stringify({ error: "Not Found" }), { status: 404, headers: jsonHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: jsonHeaders });
  }
}

// =============================================================================
// ฟังก์ชันอ่านและแปลงไฟล์ M3U (Cache 10 นาที)
// =============================================================================
async function getParsedM3U() {
  const cache = caches.default;
  const cacheKey = new Request(M3U_URL);
  let response = await cache.match(cacheKey);

  if (!response) {
    const fetched = await fetch(M3U_URL);
    if (!fetched.ok) throw new Error("ไม่สามารถดึงไฟล์ M3U จาก GitHub ได้");
    const text = await fetched.text();
    response = new Response(text, {
      headers: { "Cache-Control": "public, max-age=600" }
    });
    await cache.put(cacheKey, response.clone());
  }

  const m3uText = await response.text();
  return parseM3U(m3uText);
}

function parseM3U(text) {
  const lines = text.split(/\r?\n/);
  const items = [];
  let current = null;

  for (let rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXTINF:")) {
      if (current && current.urls.length > 0) {
        items.push(current);
      }

      const logoMatch = line.match(/tvg-logo="([^"]+)"/);
      const groupMatch = line.match(/group-title="([^"]+)"/);
      const commaIdx = line.lastIndexOf(",");
      const title = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : "Unknown Title";

      current = {
        id: `jav_${items.length + 1}`,
        name: title,
        logo: logoMatch ? logoMatch[1] : "",
        group: groupMatch ? groupMatch[1].trim() : "Uncategorized",
        userAgent: "",
        referrer: "",
        subtitle: "",
        urls: []
      };
    } else if (current) {
      if (line.startsWith("#EXTVLCOPT:http-user-agent=")) {
        current.userAgent = line.replace("#EXTVLCOPT:http-user-agent=", "").trim();
      } else if (line.startsWith("#EXTVLCOPT:http-referrer=")) {
        current.referrer = line.replace("#EXTVLCOPT:http-referrer=", "").trim();
      } else if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=SUBTITLES")) {
        const uriMatch = line.match(/URI="([^"]+)"/);
        if (uriMatch && uriMatch[1].trim() !== "") {
          current.subtitle = uriMatch[1].trim();
        }
      } else if (!line.startsWith("#")) {
        if (line.startsWith("http://") || line.startsWith("https://")) {
          current.urls.push(line);
        }
      }
    }
  }

  if (current && current.urls.length > 0) {
    items.push(current);
  }

  return items;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges"
  };
}
