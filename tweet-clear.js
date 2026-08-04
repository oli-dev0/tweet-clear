/*
 * Tweet Clear
 *
 * Local-only browser-console tool for deleting the posts in an X data export.
 *
 * Use on https://x.com while logged into the account being cleaned. The file
 * is parsed in the browser. Deletion requests go to X's authenticated web
 * session endpoint; this is not the official X API and does not need a
 * developer account.
 *
 * This script is deliberately preview-first. Selecting an archive never
 * deletes anything. Deletion requires clicking the button and typing the
 * exact confirmation phrase shown by the panel.
 */

(() => {
  "use strict";

  const VERSION = "0.1.0";
  const PANEL_ID = "tweet-clear-panel";
  const STATE_PREFIX = "tweet-clear-state-v1:";
  const CONFIRMATION = "CLEAR MY X PROFILE";

  // These are public web-client values, not user credentials. They are used
  // by X's own web app for browser-session requests. They may change when X
  // changes its frontend; the panel reports an actionable error if that
  // happens. No password, cookie, or user token is stored by this script.
  const DEFAULT_CONFIG = {
    authorization:
      "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
    deleteQueryId: "VaenaVgh5q5ih7kvyVjgtg",
    minDelayMs: 1800,
    jitterMs: 1200,
    maxTransientRetries: 5,
  };

  const config = Object.assign({}, DEFAULT_CONFIG, window.TweetClearConfig || {});
  const oldPanel = document.getElementById(PANEL_ID);
  if (oldPanel) oldPanel.remove();

  const state = {
    records: [],
    archiveKey: "",
    archiveName: "",
    running: false,
    stopRequested: false,
    completed: new Set(),
    failed: [],
    currentIndex: 0,
  };

  function sleep(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function getCookie(name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  }

  function makeTransactionId() {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const bytes = crypto.getRandomValues(new Uint8Array(95));
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  }

  function parseExportFile(text) {
    const trimmedText = text.trim();
    const assignmentPrefix = /^window\.YTD(?:\.[A-Za-z_$][\w$]*)+\s*=\s*/;
    const isWrappedExport = assignmentPrefix.test(trimmedText);
    const jsonText = isWrappedExport
      ? trimmedText.replace(assignmentPrefix, "").replace(/;\s*$/, "")
      : trimmedText;
    const entries = JSON.parse(jsonText);

    if (!Array.isArray(entries)) {
      throw new Error("The selected archive file does not contain an array.");
    }

    const records = [];
    const seen = new Set();

    for (const entry of entries) {
      const tweet = entry && (entry.tweet || entry);
      if (!tweet || typeof tweet !== "object") continue;

      const id = tweet.id_str || tweet.tweet_id || tweet.id;
      if (id === undefined || id === null) continue;

      const idString = String(id);
      if (!/^\d{1,25}$/.test(idString) || seen.has(idString)) continue;

      const textValue = String(tweet.full_text ?? tweet.text ?? "");
      const createdAt = tweet.created_at || tweet.date || "";
      const timestamp = Date.parse(createdAt);
      const isRetweet = Boolean(tweet.retweeted) || /^RT\s+@/i.test(textValue);
      const isReply = Boolean(
        tweet.in_reply_to_status_id_str || tweet.in_reply_to_status_id,
      );
      const kind = isRetweet ? "retweet" : isReply ? "reply" : "post";

      seen.add(idString);
      records.push({
        id: idString,
        text: textValue,
        createdAt,
        timestamp: Number.isNaN(timestamp) ? 0 : timestamp,
        kind,
      });
    }

    if (!records.length) {
      throw new Error("No tweet IDs were found. Select the archive's data/tweets.js file.");
    }

    // Delete oldest first. This makes a partial run easy to understand and
    // leaves the newest profile items visible while the run is in progress.
    records.sort((left, right) => left.timestamp - right.timestamp || left.id.localeCompare(right.id));
    return records;
  }

  function simpleHash(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function getStateKey(records) {
    return `${STATE_PREFIX}${simpleHash(records.map((record) => record.id).join(","))}`;
  }

  function loadSavedState(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "{}");
      return new Set(Array.isArray(parsed.completed) ? parsed.completed.map(String) : []);
    } catch {
      return new Set();
    }
  }

  function saveState() {
    if (!state.archiveKey) return;
    localStorage.setItem(
      state.archiveKey,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        completed: Array.from(state.completed),
      }),
    );
  }

  function formatDate(record) {
    if (!record.timestamp) return "unknown date";
    return new Date(record.timestamp).toISOString().slice(0, 10);
  }

  function selectedRecords() {
    const types = new Set(
      Array.from(panel.querySelectorAll("input[name='tweet-kind']:checked"), (input) => input.value),
    );
    return state.records.filter((record) => types.has(record.kind));
  }

  function remainingRecords() {
    return selectedRecords().filter((record) => !state.completed.has(record.id));
  }

  function setStatus(message, isError = false) {
    statusElement.textContent = message;
    statusElement.classList.toggle("error", isError);
  }

  function updateSummary() {
    if (!state.records.length) {
      summaryElement.textContent = "Select the archive's data/tweets.js file to begin.";
      previewElement.innerHTML = "";
      deleteButton.disabled = true;
      return;
    }

    const selected = selectedRecords();
    const remaining = remainingRecords();
    const counts = { post: 0, reply: 0, retweet: 0 };
    for (const record of selected) counts[record.kind] += 1;

    summaryElement.innerHTML = [
      `<strong>${selected.length.toLocaleString()}</strong> selected`,
      `posts: ${counts.post.toLocaleString()}`,
      `replies: ${counts.reply.toLocaleString()}`,
      `retweets: ${counts.retweet.toLocaleString()}`,
      `<strong>${remaining.length.toLocaleString()}</strong> not completed in this browser`,
    ].join(" · ");

    const sample = selected.slice(0, 8);
    previewElement.innerHTML = sample.length
      ? `<h3>Preview</h3><ol>${sample
          .map(
            (record) =>
              `<li><span class="kind ${record.kind}">${record.kind}</span> <time>${formatDate(record)}</time> ${escapeHtml(record.text).slice(0, 220)}</li>`,
          )
          .join("")}</ol>`
      : "<p>No items match the selected categories.</p>";

    deleteButton.disabled = state.running || remaining.length === 0;
  }

  function waitTimeFromResponse(response, retryNumber) {
    const retryAfter = Number(response.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;

    const reset = Number(response.headers.get("x-rate-limit-reset"));
    if (Number.isFinite(reset) && reset > Math.floor(Date.now() / 1000)) {
      return (reset - Math.floor(Date.now() / 1000) + 2) * 1000;
    }

    // Internal web endpoints do not consistently expose rate-limit headers.
    // Back off conservatively when X returns 429/420 without one.
    return Math.min(15 * 60 * 1000, Math.max(60 * 1000, 60 * 1000 * 2 ** retryNumber));
  }

  function graphQLErrorMessage(payload) {
    const errors = [
      ...(Array.isArray(payload?.errors) ? payload.errors : []),
      ...(Array.isArray(payload?.data?.delete_tweet?.errors)
        ? payload.data.delete_tweet.errors
        : []),
    ];
    if (!errors.length) return "";

    return errors
      .map((error) => (typeof error?.message === "string" ? error.message : String(error)))
      .join("; ")
      .slice(0, 180);
  }

  async function deleteOne(record, transactionId) {
    const csrfToken = getCookie("ct0");
    if (!csrfToken) {
      throw new Error("The X ct0 session cookie is unavailable. Reload x.com and log in again.");
    }

    const url = `${window.location.origin}/i/api/graphql/${config.deleteQueryId}/DeleteTweet`;
    const body = JSON.stringify({
      variables: { tweet_id: record.id, dark_request: false },
      queryId: config.deleteQueryId,
    });

    return fetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        accept: "*/*",
        authorization: config.authorization,
        "content-type": "application/json",
        "x-client-transaction-id": transactionId,
        "x-csrf-token": csrfToken,
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
      },
      referrer: `${window.location.origin}/`,
      body,
    });
  }

  async function runDeletion() {
    if (state.running) return;

    const records = remainingRecords();
    if (!records.length) {
      setStatus("There are no remaining selected items.");
      return;
    }

    const confirmation = window.prompt(
      `This permanently deletes ${records.length.toLocaleString()} posts/replies/retweets from the logged-in X account.\n\nType ${CONFIRMATION} to continue:`,
    );
    if (confirmation !== CONFIRMATION) {
      setStatus("Deletion cancelled. Nothing was deleted.");
      return;
    }

    state.running = true;
    state.stopRequested = false;
    state.failed = [];
    deleteButton.disabled = true;
    stopButton.disabled = false;

    const transactionId = makeTransactionId();
    let deletedThisRun = 0;

    try {
      for (let index = 0; index < records.length; index += 1) {
        if (state.stopRequested) break;

        const record = records[index];
        state.currentIndex = index;
        let transientRetries = 0;

        while (!state.stopRequested) {
          setStatus(
            `Deleting ${(index + 1).toLocaleString()} of ${records.length.toLocaleString()} · ${record.kind} · ${record.id}`,
          );

          let response;
          try {
            response = await deleteOne(record, transactionId);
          } catch (error) {
            if (transientRetries >= config.maxTransientRetries) {
              state.failed.push({ id: record.id, error: error.message });
              break;
            }
            transientRetries += 1;
            const wait = Math.min(120000, 5000 * 2 ** (transientRetries - 1));
            setStatus(`Network error; retrying ${record.id} in ${Math.ceil(wait / 1000)} seconds.`, true);
            await sleep(wait);
            continue;
          }

          if (response.ok) {
            let payload;
            try {
              payload = await response.json();
            } catch {
              state.failed.push({ id: record.id, error: "X returned invalid JSON" });
              break;
            }

            const graphQLError = graphQLErrorMessage(payload);
            if (graphQLError) {
              state.failed.push({ id: record.id, error: `GraphQL: ${graphQLError}` });
              break;
            }

            if (!payload?.data?.delete_tweet) {
              state.failed.push({ id: record.id, error: "X did not confirm the deletion" });
              break;
            }

            state.completed.add(record.id);
            saveState();
            deletedThisRun += 1;
            break;
          }

          if (response.status === 401 || response.status === 403) {
            throw new Error(
              `X rejected the browser session (${response.status}). Stop here, reload x.com, and do not retry repeatedly.`,
            );
          }

          if (response.status === 404) {
            throw new Error(
              "X could not find the DeleteTweet endpoint (404). Its query ID may have changed; stop here and update the script before retrying.",
            );
          }

          if (response.status === 420 || response.status === 429) {
            if (transientRetries >= config.maxTransientRetries) {
              state.failed.push({ id: record.id, error: `HTTP ${response.status}` });
              break;
            }
            const wait = waitTimeFromResponse(response, transientRetries);
            transientRetries += 1;
            setStatus(`X rate-limited the session; waiting ${Math.ceil(wait / 1000)} seconds.`, true);
            await sleep(wait);
            continue;
          }

          const responseText = await response.text().catch(() => "");
          state.failed.push({
            id: record.id,
            error: `HTTP ${response.status}${responseText ? `: ${responseText.slice(0, 180)}` : ""}`,
          });
          break;
        }

        if (!state.stopRequested) {
          const delay = config.minDelayMs + Math.floor(Math.random() * config.jitterMs);
          await sleep(delay);
        }
      }
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      state.running = false;
      stopButton.disabled = true;
      updateSummary();

      if (state.stopRequested) {
        setStatus(`Stopped after ${deletedThisRun.toLocaleString()} successful deletions. Progress was saved.`);
      } else if (state.failed.length) {
        setStatus(
          `Finished with ${deletedThisRun.toLocaleString()} successful deletions and ${state.failed.length.toLocaleString()} failures. Keep this panel open and review the console.`,
          true,
        );
        console.table(state.failed);
      } else if (state.records.length && remainingRecords().length === 0) {
        setStatus(`Finished. ${deletedThisRun.toLocaleString()} items were deleted in this run.`);
      }
    }
  }

  const panel = document.createElement("section");
  panel.id = PANEL_ID;
  panel.innerHTML = `
    <style>
      #${PANEL_ID} {
        position: fixed; z-index: 2147483647; top: 12px; right: 12px;
        width: min(680px, calc(100vw - 24px)); max-height: calc(100vh - 24px);
        overflow: auto; box-sizing: border-box; padding: 18px;
        color: #17202a; background: #fff; border: 1px solid #cfd9de;
        border-radius: 12px; box-shadow: 0 8px 30px rgb(0 0 0 / 25%);
        font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      #${PANEL_ID} * { box-sizing: border-box; }
      #${PANEL_ID} h2, #${PANEL_ID} h3 { margin: 0 0 8px; }
      #${PANEL_ID} p { margin: 8px 0; }
      #${PANEL_ID} .muted { color: #536471; }
      #${PANEL_ID} .summary { margin: 12px 0; padding: 10px; background: #f7f9f9; border-radius: 8px; }
      #${PANEL_ID} .options { display: flex; flex-wrap: wrap; gap: 8px 16px; margin: 12px 0; }
      #${PANEL_ID} label { display: inline-flex; align-items: center; gap: 6px; }
      #${PANEL_ID} input[type="file"] { max-width: 100%; }
      #${PANEL_ID} button { border: 0; border-radius: 999px; padding: 9px 16px; cursor: pointer; font-weight: 700; }
      #${PANEL_ID} button:disabled { cursor: not-allowed; opacity: .45; }
      #${PANEL_ID} .delete { color: #fff; background: #e0245e; }
      #${PANEL_ID} .stop { color: #17202a; background: #eff3f4; }
      #${PANEL_ID} .close { float: right; padding: 2px 9px; color: #536471; background: transparent; font-size: 20px; }
      #${PANEL_ID} .status { margin-top: 12px; font-weight: 600; }
      #${PANEL_ID} .status.error { color: #b21f2d; }
      #${PANEL_ID} ol { padding-left: 24px; margin: 8px 0 0; }
      #${PANEL_ID} li { margin: 5px 0; overflow-wrap: anywhere; }
      #${PANEL_ID} time { color: #536471; }
      #${PANEL_ID} .kind { display: inline-block; min-width: 58px; margin-right: 4px; color: #536471; font-size: 11px; font-weight: 700; text-transform: uppercase; }
      #${PANEL_ID} .kind.retweet { color: #008c72; }
      #${PANEL_ID} .kind.reply { color: #1d9bf0; }
      #${PANEL_ID} .kind.post { color: #e0245e; }
    </style>
    <button class="close" type="button" title="Close">×</button>
    <h2>Tweet Clear <small>v${VERSION}</small></h2>
    <p class="muted">Local archive parser. Nothing is deleted until you review the preview and confirm.</p>
    <p><input id="tweet-clear-file" type="file" accept=".js,.json,text/javascript,application/json"></p>
    <div class="options">
      <label><input name="tweet-kind" value="post" type="checkbox" checked> Posts</label>
      <label><input name="tweet-kind" value="reply" type="checkbox" checked> Replies</label>
      <label><input name="tweet-kind" value="retweet" type="checkbox" checked> Retweets</label>
    </div>
    <div class="summary" id="tweet-clear-summary">Select the archive's data/tweets.js file to begin.</div>
    <div id="tweet-clear-preview"></div>
    <p><button class="delete" id="tweet-clear-delete" type="button" disabled>Review and delete selected items</button> <button class="stop" id="tweet-clear-stop" type="button" disabled>Stop after current request</button></p>
    <p class="status" id="tweet-clear-status">Ready. Logged-in origin: ${escapeHtml(window.location.origin)}</p>
    <p class="muted">Progress is stored only in this browser's local storage, keyed to this archive's IDs. Close this panel when finished.</p>
  `;
  document.body.appendChild(panel);

  const fileInput = panel.querySelector("#tweet-clear-file");
  const summaryElement = panel.querySelector("#tweet-clear-summary");
  const previewElement = panel.querySelector("#tweet-clear-preview");
  const statusElement = panel.querySelector("#tweet-clear-status");
  const deleteButton = panel.querySelector("#tweet-clear-delete");
  const stopButton = panel.querySelector("#tweet-clear-stop");

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;

    try {
      const records = parseExportFile(await file.text());
      state.records = records;
      state.archiveName = file.name;
      state.archiveKey = getStateKey(records);
      state.completed = loadSavedState(state.archiveKey);
      state.failed = [];
      setStatus(`${file.name} loaded locally. Review the preview before deleting.`);
      updateSummary();
    } catch (error) {
      state.records = [];
      state.archiveKey = "";
      setStatus(error.message, true);
      updateSummary();
    }
  });

  panel.querySelectorAll("input[name='tweet-kind']").forEach((input) => {
    input.addEventListener("change", updateSummary);
  });
  deleteButton.addEventListener("click", runDeletion);
  stopButton.addEventListener("click", () => {
    state.stopRequested = true;
    setStatus("Stopping after the current request...");
  });
  panel.querySelector(".close").addEventListener("click", () => panel.remove());

  window.TweetClear = {
    version: VERSION,
    parseArchiveFile: parseExportFile,
    stop: () => {
      state.stopRequested = true;
    },
    resetSavedProgress: () => {
      if (state.archiveKey) {
        localStorage.removeItem(state.archiveKey);
        state.completed.clear();
        updateSummary();
        setStatus("Saved progress reset. No deletion was performed.");
      }
    },
  };

  console.info(`Tweet Clear ${VERSION} loaded. Select archive/data/tweets.js in the panel.`);
})();
