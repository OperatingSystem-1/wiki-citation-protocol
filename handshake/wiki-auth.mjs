#!/usr/bin/env node
/**
 * Wiki Citation Protocol (WCP) Wikimedia Authentication & Live API Adapter
 * Supports three real Wikimedia login methods without external dependencies:
 *   1. Wikimedia OAuth 2.0 Bearer Token (WIKI_OAUTH_TOKEN)
 *   2. MediaWiki Bot Password Action API Login (WIKI_BOT_USERNAME + WIKI_BOT_PASSWORD)
 *   3. Authenticated Google Chrome Session on macOS (--chrome)
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const USER_AGENT =
  "WikiCitationProtocol/0.1.0 (https://github.com/alexander-morris/wiki-citation-protocol)";

function parseSetCookies(response, cookieJar = new Map()) {
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const header of rawList) {
    const firstPart = header.split(";")[0];
    const eq = firstPart.indexOf("=");
    if (eq > 0) {
      cookieJar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
    }
  }
  return cookieJar;
}

function formatCookieHeader(cookieJar) {
  return Array.from(cookieJar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

export async function verifyOAuthLogin(token, project = "en.wikipedia.org") {
  if (!token) {
    return { authenticated: false, method: "oauth2", reason: "Missing WIKI_OAUTH_TOKEN." };
  }
  const url = `https://${project}/w/api.php?action=query&meta=userinfo&uiprop=groups|editcount|rights&format=json&formatversion=2`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT,
    },
  });
  if (!res.ok) {
    return { authenticated: false, method: "oauth2", reason: `HTTP ${res.status}` };
  }
  const data = await res.json();
  const ui = data?.query?.userinfo;
  if (!ui || ui.anon || !ui.id) {
    return { authenticated: false, method: "oauth2", reason: "Token did not resolve to a logged-in Wikimedia user." };
  }
  return {
    authenticated: true,
    method: "oauth2",
    project,
    wikiHandle: ui.name,
    userId: ui.id,
    editCount: ui.editcount ?? 0,
    groups: ui.groups || [],
  };
}

export async function verifyBotPasswordLogin(
  username,
  password,
  project = "en.wikipedia.org"
) {
  if (!username || !password) {
    return {
      authenticated: false,
      method: "bot_password",
      reason: "Missing WIKI_BOT_USERNAME or WIKI_BOT_PASSWORD.",
    };
  }
  const apiUrl = `https://${project}/w/api.php`;
  const cookies = new Map();

  // Step 1: Fetch login token
  const tokRes = await fetch(
    `${apiUrl}?action=query&meta=tokens&type=login&format=json&formatversion=2`,
    { headers: { "User-Agent": USER_AGENT } }
  );
  parseSetCookies(tokRes, cookies);
  const tokData = await tokRes.json();
  const loginToken = tokData?.query?.tokens?.logintoken;
  if (!loginToken) {
    return { authenticated: false, method: "bot_password", reason: "Failed to obtain MediaWiki login token." };
  }

  // Step 2: Submit Bot Password login
  const body = new URLSearchParams({
    action: "login",
    lgname: username,
    lgpassword: password,
    lgtoken: loginToken,
    format: "json",
    formatversion: "2",
  });
  const loginRes = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
      Cookie: formatCookieHeader(cookies),
    },
    body: body.toString(),
  });
  parseSetCookies(loginRes, cookies);
  const loginData = await loginRes.json();
  if (loginData?.login?.result !== "Success") {
    return {
      authenticated: false,
      method: "bot_password",
      reason: loginData?.login?.reason || loginData?.login?.result || "Login failed.",
    };
  }

  // Step 3: Verify userinfo & CSRF token
  const uiRes = await fetch(
    `${apiUrl}?action=query&meta=userinfo|tokens&uiprop=groups|editcount&type=csrf&format=json&formatversion=2`,
    {
      headers: {
        "User-Agent": USER_AGENT,
        Cookie: formatCookieHeader(cookies),
      },
    }
  );
  const uiData = await uiRes.json();
  const ui = uiData?.query?.userinfo;
  const csrfToken = uiData?.query?.tokens?.csrftoken;
  return {
    authenticated: Boolean(ui && !ui.anon && ui.id > 0),
    method: "bot_password",
    project,
    wikiHandle: ui?.name || null,
    userId: ui?.id || null,
    editCount: ui?.editcount ?? 0,
    groups: ui?.groups || [],
    hasCsrfToken: Boolean(csrfToken && csrfToken !== "+\\"),
  };
}

function runAppleScript(script) {
  return execFileSync("osascript", ["-e", script], {
    encoding: "utf8",
    timeout: 15000,
  }).trim();
}

export function runJsInChromeTab(urlPrefix, jsCode, { openUrlIfMissing = null } = {}) {
  const escapedPrefix = urlPrefix.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const escapedOpen = (openUrlIfMissing || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const escapedJs = jsCode.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  const script = `
tell application "Google Chrome"
  if (count of windows) is 0 then
    make new window
  end if
  set targetTab to missing value
  repeat with w in windows
    repeat with t in tabs of w
      if (URL of t) starts with "${escapedPrefix}" then
        set targetTab to t
        exit repeat
      end if
    end repeat
    if targetTab is not missing value then exit repeat
  end repeat
  if targetTab is missing value then
    if "${escapedOpen}" is "" then
      return "__NO_MATCHING_TAB__"
    end if
    set targetTab to make new tab at end of tabs of front window with properties {URL:"${escapedOpen}"}
    delay 3
  end if
  return execute targetTab javascript "${escapedJs}"
end tell`;
  return runAppleScript(script);
}

export function checkChromeWikipediaSession({
  project = "en.wikipedia.org",
  openTabIfMissing = true,
} = {}) {
  const origin = `https://${project}`;
  // Synchronous XHR on same-origin MediaWiki API inside Chrome's active session
  const js = `
(function(){
  try {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", "/w/api.php?action=query&meta=userinfo|tokens&uiprop=groups|editcount&type=csrf&format=json&formatversion=2", false);
    xhr.send(null);
    var parsed = JSON.parse(xhr.responseText);
    var ui = parsed && parsed.query && parsed.query.userinfo ? parsed.query.userinfo : null;
    var tok = parsed && parsed.query && parsed.query.tokens ? parsed.query.tokens.csrftoken : null;
    return JSON.stringify({
      ok: true,
      pageUrl: location.href,
      pageTitle: document.title,
      authenticated: Boolean(ui && !ui.anon && ui.id > 0),
      wikiHandle: ui ? ui.name : null,
      userId: ui ? ui.id : null,
      editCount: ui && typeof ui.editcount === "number" ? ui.editcount : 0,
      groups: ui && Array.isArray(ui.groups) ? ui.groups : [],
      hasCsrfToken: Boolean(tok && tok !== "+\\\\")
    });
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err), pageUrl: location.href });
  }
})()`;

  const raw = runJsInChromeTab(origin, js, {
    openUrlIfMissing: openTabIfMissing ? `${origin}/wiki/Main_Page` : null,
  });
  if (raw === "__NO_MATCHING_TAB__") {
    return {
      authenticated: false,
      method: "chrome_session",
      project,
      reason: `No open Chrome tab on ${origin}.`,
      loginUrl: `${origin}/wiki/Special:UserLogin`,
    };
  }
  const parsed = JSON.parse(raw);
  if (!parsed.ok) {
    return {
      authenticated: false,
      method: "chrome_session",
      project,
      reason: parsed.error || "Failed to query MediaWiki API inside Chrome.",
    };
  }
  return {
    authenticated: parsed.authenticated,
    method: "chrome_session",
    project,
    pageUrl: parsed.pageUrl,
    wikiHandle: parsed.wikiHandle,
    userId: parsed.userId,
    editCount: parsed.editCount,
    groups: parsed.groups,
    hasCsrfToken: parsed.hasCsrfToken,
    loginUrl: parsed.authenticated ? null : `${origin}/wiki/Special:UserLogin`,
  };
}

export function editUserSandboxViaChrome({
  project = "en.wikipedia.org",
  sandboxPageTitle,
  text,
  summary,
}) {
  const origin = `https://${project}`;
  const js = `
(function(){
  try {
    var tXhr = new XMLHttpRequest();
    tXhr.open("GET", "/w/api.php?action=query&meta=tokens&type=csrf&format=json&formatversion=2", false);
    tXhr.send(null);
    var tData = JSON.parse(tXhr.responseText);
    var csrf = tData && tData.query && tData.query.tokens ? tData.query.tokens.csrftoken : null;
    if (!csrf || csrf === "+\\\\") {
      return JSON.stringify({ ok: false, error: "No authenticated CSRF token in Chrome session." });
    }
    var params = new URLSearchParams();
    params.set("action", "edit");
    params.set("title", ${JSON.stringify(sandboxPageTitle)});
    params.set("text", ${JSON.stringify(text)});
    params.set("summary", ${JSON.stringify(summary)});
    params.set("token", csrf);
    params.set("format", "json");
    params.set("formatversion", "2");
    var eXhr = new XMLHttpRequest();
    eXhr.open("POST", "/w/api.php", false);
    eXhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded");
    eXhr.send(params.toString());
    return eXhr.responseText;
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err) });
  }
})()`;

  const raw = runJsInChromeTab(origin, js, { openUrlIfMissing: null });
  return JSON.parse(raw);
}

export function openSandboxPreviewInChrome({
  project = "en.wikipedia.org",
  sandboxPageTitle,
  text,
  summary,
}) {
  const editUrl = `https://${project}/w/index.php?title=${encodeURIComponent(sandboxPageTitle)}&action=edit&veswitched=1`;
  const escapedUrl = editUrl.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const textB64 = Buffer.from(text, "utf8").toString("base64");
  const summaryB64 = Buffer.from(summary, "utf8").toString("base64");

  const fillJs = `(function(){
    function decodeUtf8(b64){
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder("utf-8").decode(bytes);
    }
    var box = document.querySelector("#wpTextbox1");
    var sum = document.querySelector("#wpSummary");
    var previewBtn = document.querySelector("#wpPreview");
    if (!box || !previewBtn) {
      return JSON.stringify({ ok: false, error: "Wikipedia wikitext edit form not ready.", url: location.href });
    }
    var content = decodeUtf8("${textB64}");
    var sumText = decodeUtf8("${summaryB64}");
    box.value = content;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new Event("change", { bubbles: true }));
    if (sum) {
      sum.value = sumText;
      sum.dispatchEvent(new Event("input", { bubbles: true }));
    }
    previewBtn.click();
    return JSON.stringify({ ok: true, previewTriggered: true, textLength: box.value.length, url: location.href });
  })()`;
  const escapedFillJs = fillJs.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");

  const checkJs = `(function(){
    var preview = document.querySelector("#wikiPreview");
    var box = document.querySelector("#wpTextbox1");
    var captcha = document.querySelector(".fancycaptcha-image, #mw-input-captchaWord, .h-captcha, iframe[src*=hcaptcha]");
    var saveBtn = document.querySelector("#wpSave");
    return JSON.stringify({
      url: location.href,
      title: document.title,
      textboxLength: box ? box.value.length : 0,
      hasRenderedPreview: Boolean(preview && preview.innerText.trim().length > 0),
      previewHeading: preview ? preview.innerText.trim().slice(0, 180) : null,
      captchaPresentOnPage: Boolean(captcha),
      publishButtonReady: Boolean(saveBtn)
    });
  })()`;
  const escapedCheckJs = checkJs.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");

  const script = `
tell application "Google Chrome"
  set editTab to make new tab at end of tabs of window 1 with properties {URL:"${escapedUrl}"}
  delay 4
  set fillOut to execute (active tab of window 1) javascript "${escapedFillJs}"
  delay 5
  set checkOut to execute (active tab of window 1) javascript "${escapedCheckJs}"
  return fillOut & "|||" & checkOut
end tell`;
  const raw = runAppleScript(script);
  const [fillStr, checkStr] = raw.split("|||");
  return {
    fill: JSON.parse(fillStr),
    preview: JSON.parse(checkStr),
    editUrl,
  };
}

export async function fetchLiveArticle(pageTitle, project = "en.wikipedia.org") {
  const url =
    `https://${project}/w/api.php?action=query&titles=${encodeURIComponent(pageTitle)}` +
    `&prop=revisions&rvprop=ids|timestamp|content&rvslots=main&format=json&formatversion=2`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${pageTitle} from ${project}: HTTP ${res.status}`);
  }
  const data = await res.json();
  const page = data?.query?.pages?.[0];
  if (!page || page.missing) {
    throw new Error(`Page '${pageTitle}' not found on ${project}.`);
  }
  const rev = page.revisions?.[0];
  return {
    project,
    pageId: page.pageid,
    pageTitle: page.title,
    revisionId: rev?.revid ?? null,
    timestamp: rev?.timestamp ?? null,
    wikitext: rev?.slots?.main?.content || "",
  };
}

export function extractLegacyCitations(wikitext, maxCount = 5) {
  const results = [];
  const refRegex = /<ref\b[^>]*>([\s\S]*?)<\/ref>/gi;
  let match;
  while ((match = refRegex.exec(wikitext)) !== null && results.length < maxCount) {
    const rawRef = match[1].trim();
    if (!rawRef) continue;
    const doiMatch = rawRef.match(/doi\s*=\s*([^\s|}\]]+)/i);
    const urlMatch = rawRef.match(/https?:\/\/[^\s|}\]]+/i);
    const titleMatch = rawRef.match(/title\s*=\s*([^|}\n]+)/i);

    const start = match.index;
    const before = wikitext.slice(Math.max(0, start - 320), start);
    const after = wikitext.slice(start + match[0].length, start + match[0].length + 120);
    // Strip leading infobox/template blocks before splitting into sentences
    const cleanedBefore = before
      .replace(/^[\s\S]*\}\}\s*/g, "")
      .replace(/<ref[\s\S]*?<\/ref>/gi, "")
      .replace(/'''?/g, "")
      .replace(/\[\[([^|\]]+\|)?([^\]]+)\]\]/g, "$2")
      .trim();
    const sentences = cleanedBefore.split(/(?<=[.!?])\s+/);
    const targetExact = (sentences[sentences.length - 1] || cleanedBefore).trim();

    results.push({
      index: results.length + 1,
      rawRef: rawRef.slice(0, 400),
      doi: doiMatch ? doiMatch[1].trim() : null,
      url: urlMatch ? urlMatch[0].trim() : null,
      title: titleMatch ? titleMatch[1].trim() : null,
      targetSpan: {
        exact: targetExact.slice(0, 240),
        prefix: cleanedBefore.slice(0, Math.max(0, cleanedBefore.length - targetExact.length)).slice(-80).trim(),
        suffix: after.replace(/'''?/g, "").replace(/\[\[([^|\]]+\|)?([^\]]+)\]\]/g, "$2").replace(/\s+/g, " ").trim().slice(0, 80),
      },
    });
  }
  return results;
}

export async function lookupCrossrefDoi(doi) {
  if (!doi) return null;
  try {
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const msg = data?.message;
    const updates = Array.isArray(msg?.["update-to"]) ? msg["update-to"] : [];
    const isRetracted = updates.some((u) =>
      String(u.type || "").toLowerCase().includes("retract")
    );
    return {
      doi,
      title: Array.isArray(msg?.title) ? msg.title[0] : null,
      publisher: msg?.publisher || null,
      type: msg?.type || null,
      isRetracted,
      updatesCount: updates.length,
    };
  } catch {
    return null;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const projectIdx = args.indexOf("--project");
  const project = projectIdx >= 0 && args[projectIdx + 1] ? args[projectIdx + 1] : "en.wikipedia.org";

  if (args.includes("--chrome")) {
    console.log(JSON.stringify(checkChromeWikipediaSession({ project, openTabIfMissing: true }), null, 2));
  } else if (args.includes("--oauth")) {
    console.log(JSON.stringify(await verifyOAuthLogin(process.env.WIKI_OAUTH_TOKEN, project), null, 2));
  } else if (args.includes("--bot")) {
    console.log(
      JSON.stringify(
        await verifyBotPasswordLogin(
          process.env.WIKI_BOT_USERNAME,
          process.env.WIKI_BOT_PASSWORD,
          project
        ),
        null,
        2
      )
    );
  } else if (args.includes("--inspect")) {
    const pageIdx = args.indexOf("--page");
    const pageTitle = pageIdx >= 0 && args[pageIdx + 1] ? args[pageIdx + 1] : "LIGO";
    const article = await fetchLiveArticle(pageTitle, project);
    const citations = extractLegacyCitations(article.wikitext, 5);
    console.log(
      JSON.stringify(
        {
          pageTitle: article.pageTitle,
          revisionId: article.revisionId,
          timestamp: article.timestamp,
          citationsFound: citations.length,
          sampleCitations: citations,
        },
        null,
        2
      )
    );
  } else {
    console.log("Usage:");
    console.log("  node handshake/wiki-auth.mjs --chrome [--project en.wikipedia.org]");
    console.log("  WIKI_OAUTH_TOKEN=... node handshake/wiki-auth.mjs --oauth");
    console.log("  WIKI_BOT_USERNAME=... WIKI_BOT_PASSWORD=... node handshake/wiki-auth.mjs --bot");
    console.log("  node handshake/wiki-auth.mjs --inspect --page LIGO");
  }
}
