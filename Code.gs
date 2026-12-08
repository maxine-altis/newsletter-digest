// ── Configuration ────────────────────────────────────────────────────────────
// The digest is sent to whichever Google account authorized the script.
// No email address is hardcoded.
const CONFIG = {
  LABEL: 'Newsletters',
  MODEL: 'claude-sonnet-4-6',
  API_URL: 'https://api.anthropic.com/v1/messages',
  MAX_BODY_CHARS: 18000,
  MAX_TOKENS: 8192,
  TRIGGER_HOUR: 7, // 7-8 AM local window
  TIMEZONE: 'America/New_York',
  PARALLEL_CALLS: 5 // concurrent Claude requests per batch
};

function getRecipientEmail() {
  // getEffectiveUser is reliable in time-based triggers on Workspace domains;
  // getActiveUser works in manual runs but can return empty in triggers.
  // Script property RECIPIENT_EMAIL is the last-resort fallback.
  var email = '';
  try { email = Session.getEffectiveUser().getEmail(); } catch (_) {}
  if (!email) {
    try { email = Session.getActiveUser().getEmail(); } catch (_) {}
  }
  if (!email) {
    email = PropertiesService.getScriptProperties().getProperty('RECIPIENT_EMAIL') || '';
  }
  if (!email) {
    throw new Error('Could not determine recipient email. Set RECIPIENT_EMAIL in Script Properties as a fallback.');
  }
  return email;
}

// ── Entry Point ─────────────────────────────────────────────────────────────
function main() {
  const now = new Date();
  const day = now.getDay(); // 0=Sun, 6=Sat

  if (day === 0 || day === 6) {
    Logger.log('Weekend. Skipping.');
    return;
  }

  const isMonday = day === 1;
  const lookbackMs = (isMonday ? 72 : 24) * 60 * 60 * 1000;
  const afterDate = new Date(now.getTime() - lookbackMs);

  const results = searchNewsletters(afterDate);
  const subject = formatSubject(now);

  if (results.length === 0) {
    sendDigest(
      '<p>No newsletters found in the last ' + (isMonday ? '72' : '24') + ' hours.</p>',
      subject
    );
    Logger.log('No newsletters found. Sent empty digest.');
    return;
  }

  Logger.log('Found ' + results.length + ' newsletters. Summarizing...');

  var summaries = summarizeAll(results);

  // If every newsletter failed, the API itself is broken (no credits, bad key,
  // retired model). Send an alert with the real error instead of a digest full
  // of "Error during summarization", and leave the newsletters unread.
  var failed = summaries.filter(function(s) { return s._error; });
  if (failed.length === summaries.length) {
    sendDigest(
      '<p><strong>The Reading Brief could not summarize any of today\'s ' + summaries.length
        + ' newsletters.</strong> Newsletters were left unread.</p>'
        + '<p>Claude API error:</p><pre style="white-space: pre-wrap;">' + esc(failed[0]._error) + '</pre>',
      '\u26a0\ufe0f Reading Brief failed \u2014 ' + Utilities.formatDate(now, CONFIG.TIMEZONE, 'MMMM d, yyyy')
    );
    Logger.log('All summaries failed. Sent alert. First error: ' + failed[0]._error);
    return;
  }

  summaries = deduplicateSummaries(summaries);

  var dateRange = isMonday ? formatDateRange(afterDate, now) : null;
  var html = assembleDigest(summaries, dateRange, now);
  sendDigest(html, subject);
  markAsRead(results.map(function(r) { return r.thread; }));

  Logger.log('Done. Sent digest with ' + summaries.length + ' newsletters.');
}

// ── Gmail Search ────────────────────────────────────────────────────────────
function searchNewsletters(afterDate) {
  // Gmail's after: is day-granular, so it over-matches. Use a coarse query
  // and post-filter by the actual message timestamp to enforce a precise
  // 24h (or 72h on Mondays) window.
  var dateStr = Utilities.formatDate(afterDate, CONFIG.TIMEZONE, 'yyyy/MM/dd');
  var query = 'label:' + CONFIG.LABEL + ' after:' + dateStr;
  Logger.log('Query: ' + query + '  (cutoff: ' + afterDate.toISOString() + ')');

  var threads = GmailApp.search(query);
  var results = [];
  var cutoffMs = afterDate.getTime();

  for (var i = 0; i < threads.length; i++) {
    var messages = threads[i].getMessages();
    var latest = messages[messages.length - 1];
    if (latest.getDate().getTime() >= cutoffMs) {
      results.push({
        message: latest,
        thread: threads[i]
      });
    }
  }

  Logger.log('Gmail matched ' + threads.length + ' thread(s); ' + results.length + ' within exact time window.');
  return results;
}

// ── Summarize All Newsletters (parallel) ────────────────────────────────────
// Claude calls run in parallel batches via UrlFetchApp.fetchAll. Sequential
// calls for 15-20 newsletters ran past Apps Script's 6-minute limit, which
// kills the run silently and no digest goes out.
function summarizeAll(results) {
  var jobs = [];
  for (var i = 0; i < results.length; i++) {
    var job = { permalink: '', subject: '', from: '', summary: null, prompt: null };
    try { job.permalink = results[i].thread.getPermalink(); } catch (_) {}
    try { job.subject = results[i].message.getSubject() || ''; } catch (_) {}
    try { job.from = results[i].message.getFrom(); } catch (_) {}
    try {
      var prep = prepareSummary(results[i].message);
      if (prep.prompt) job.prompt = prep.prompt; else job.summary = prep.summary;
    } catch (e) {
      job.summary = errorSummary(job, e.message);
    }
    jobs.push(job);
  }

  var pending = jobs.filter(function(j) { return j.prompt; });
  for (var b = 0; b < pending.length; b += CONFIG.PARALLEL_CALLS) {
    var batch = pending.slice(b, b + CONFIG.PARALLEL_CALLS);
    var outcomes = callClaudeMany(batch.map(function(j) { return j.prompt; }));
    for (var k = 0; k < batch.length; k++) {
      if (outcomes[k].error) {
        Logger.log('Error summarizing "' + batch[k].subject + '": ' + outcomes[k].error);
        batch[k].summary = errorSummary(batch[k], outcomes[k].error);
      } else {
        batch[k].summary = parseSummary(outcomes[k].text, batch[k].subject, batch[k].from);
      }
    }
  }

  return jobs.map(function(j) {
    j.summary.email_link = j.permalink;
    j.summary.tagline = j.subject;
    return j.summary;
  });
}

function errorSummary(job, message) {
  return {
    name: job.subject,
    sender: job.from,
    author_or_edition: '',
    items: [],
    skippable: true,
    skip_reason: 'Error during summarization: ' + String(message).substring(0, 200),
    _error: String(message)
  };
}

// Single-newsletter path, kept for catchup functions.
function summarizeOne(message) {
  var prep = prepareSummary(message);
  if (!prep.prompt) return prep.summary;
  return parseSummary(callClaude(prep.prompt), message.getSubject(), message.getFrom());
}

// ── Build the summary prompt for one newsletter ─────────────────────────────
// Returns {prompt} or, for empty bodies, {summary} with no API call needed.
function prepareSummary(message) {
  var from = message.getFrom();
  var subject = message.getSubject();
  var body = message.getPlainBody() || '';

  // Fall back to stripped HTML if plain text is empty/tiny
  if (body.trim().length < 100) {
    var html = message.getBody() || '';
    body = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
               .replace(/<[^>]+>/g, ' ')
               .replace(/&nbsp;/g, ' ')
               .replace(/\s+/g, ' ')
               .trim();
  }

  if (body.length > CONFIG.MAX_BODY_CHARS) {
    body = body.substring(0, CONFIG.MAX_BODY_CHARS) + '\n[...truncated]';
  }

  if (body.trim().length < 20) {
    return { summary: {
      name: subject,
      sender: from,
      items: [],
      skippable: true,
      skip_reason: 'Empty or unreadable content'
    } };
  }

  var prompt = 'Summarize this newsletter email. Return ONLY valid JSON, no markdown fences.\n\n'
    + 'From: ' + from + '\n'
    + 'Subject: ' + subject + '\n\n'
    + 'Body:\n' + body + '\n\n'
    + 'Return this JSON structure:\n'
    + '{\n'
    + '  "name": "Newsletter name only, no edition suffix (e.g. The Information AM, Stratechery, Matt Levine, Axios Pro Rata, Decoding Discontinuity, Ramp Economics Lab, PitchBook - The Daily Pitch)",\n'
    + '  "author_or_edition": "Named author if applicable (e.g. Raphaelle d\'Ornano, Ara Kharazian, Rex Woodbury, Matt Levine). If no named author, a short edition descriptor from the subject such as the day/date (e.g. Tue, Apr 7) or a series name (e.g. Article Alert, Event Invitation, AI Infrastructure Newsletter).",\n'
    + '  "items": [\n'
    + '    {"text": "Substantive 2-4 sentence bullet. Use markdown **bold** for 1-3 key phrases per bullet: company names, figures, named individuals, deal names, specific concepts, or the main claim. Em dashes are fine for natural emphasis.", "link": "https://...", "key": "short-kebab-case-id"}\n'
    + '  ],\n'
    + '  "skippable": false,\n'
    + '  "skip_reason": null\n'
    + '}\n\n'
    + 'Selection rules:\n'
    + '- Pick the 4-7 most significant items. For dense opinion or analysis newsletters (Decoding Discontinuity, Stratechery, Matt Levine, Where\'s Your Ed At, Digital Native, Ramp Economics Lab), go up to 7-8 to capture distinct arguments, data points, and quotes. For thin bulletins or paywalled article alerts, 2-3 is fine.\n'
    + '- For opinion/analysis newsletters: summarize the core arguments, cited data, sourced claims, direct quotes if vivid, and the author\'s key conclusions. Multiple bullets per newsletter to capture distinct threads. These are subscribed deliberately. Do NOT skip and do NOT mark as skippable.\n'
    + '- Include: reported facts, data points, named company news, market developments, research findings, financial figures, personnel moves, M&A, fundraising, regulatory actions, direct quotes with attribution.\n'
    + '- Exclude: nav links, subscribe CTAs, social icons, unsubscribe links, footer boilerplate, "here\'s what I\'m reading" roundups without substance, events the author attended with no content reported.\n\n'
    + 'Writing rules:\n'
    + '- 2-4 sentences per bullet. Use the space to carry substance: numbers, names, specific claims. Do not over-compress.\n'
    + '- Use markdown **bold** for 1-3 high-signal phrases per bullet. Bold the CLAIM, FINDING, or SPECIFIC FACT that makes the bullet worth reading, not the speaker or source. Examples: a data point ("$30B annualized revenue"), a named event ("3.5 gigawatt deal with Broadcom and Google"), the core argument ("a recession is inevitable if the Strait of Hormuz stays closed"), the consequential action ("asked CA and DE attorneys general to investigate Musk").\n'
    + '- Do NOT bold the attribution, title, or source of a claim. In "Ken Griffin, CEO of Citadel, said a recession is inevitable if X", bold the claim ("a recession is inevitable if X"), NOT "Ken Griffin" or "CEO of Citadel". The reader scans for substance, not who said it.\n'
    + '- Do NOT bold generic connective tissue, descriptive adjectives, or dates.\n'
    + '- Em dashes (\u2014) are fine for natural emphasis or appositives. Do not use them as a default sentence separator.\n'
    + '- No editorializing adjectives: avoid "fascinating", "worth watching", "notable", "interesting", "important".\n'
    + '- No engagement bait: avoid "here\'s the thing", "here\'s what most people get wrong", "why this matters" as a pattern.\n'
    + '- Direct quotes are welcome when they add punch. Attribute them.\n\n'
    + 'Link rules:\n'
    + '- Include one substantive link per item where available (direct to the source).\n'
    + '- If no link is available for an item, omit the "link" field.\n'
    + '- Never include nav links, subscribe CTAs, social icons, or unsubscribe links.\n\n'
    + 'Key rules:\n'
    + '- "key" is a 3-6 word kebab-case identifier used for cross-newsletter deduplication, e.g. "openai-io-acquisition", "fed-september-rate-cut", "anthropic-30b-revenue". Make it specific enough to match the same story if it appears in another newsletter.\n\n'
    + 'Skippable rule:\n'
    + '- Set "skippable": true ONLY if the newsletter is purely promotional, a pure subscription CTA, a paywalled teaser with zero extractable content, or contains no reported content of any kind. Provide a brief "skip_reason" (one phrase).\n'
    + '- NEVER mark opinion/analysis newsletters as skippable. Always summarize their arguments.\n\n'
    + 'Return ONLY the JSON object.';

  return { prompt: prompt };
}

function parseSummary(text, subject, from) {
  try {
    var cleaned = text.trim();
    // Strip code fences if Claude included them
    if (cleaned.indexOf('```') === 0) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }
    return JSON.parse(cleaned);
  } catch (e) {
    Logger.log('JSON parse failed. Raw response:\n' + text);
    return {
      name: subject,
      sender: from,
      items: [],
      skippable: true,
      skip_reason: 'Could not parse summary'
    };
  }
}

// ── Cross-Newsletter Deduplication ──────────────────────────────────────────
function deduplicateSummaries(summaries) {
  var substantive = summaries.filter(function(s) {
    return !s.skippable && s.items && s.items.length > 0;
  });
  if (substantive.length < 2) return summaries;

  // Build compact payload of newsletter -> items
  var payload = substantive.map(function(s) {
    return {
      newsletter: s.name,
      items: s.items.map(function(it) {
        return { key: it.key || '', text: it.text || '' };
      })
    };
  });

  var prompt = 'You are deduplicating items across multiple newsletters covering the same period. Many newsletters cover the same stories.\n\n'
    + 'Items by newsletter:\n'
    + JSON.stringify(payload, null, 2) + '\n\n'
    + 'Identify groups where the SAME specific story is covered by multiple newsletters. For each duplicate group:\n'
    + '- Pick ONE newsletter as the canonical source (the one with the most detailed or substantive coverage).\n'
    + '- List the OTHER newsletters that also covered it (by exact name) so the canonical item can be tagged with attribution.\n'
    + '- List which items in those other newsletters should be REMOVED.\n\n'
    + 'Do NOT dedupe items that merely relate to a broader topic but cover different angles or facts. Only dedupe true coverage of the SAME story.\n\n'
    + 'Return ONLY this JSON, no markdown fences:\n'
    + '{\n'
    + '  "duplicate_groups": [\n'
    + '    {\n'
    + '      "canonical_newsletter": "exact newsletter name",\n'
    + '      "canonical_key": "key of the canonical item",\n'
    + '      "also_covered_in": ["Newsletter B", "Newsletter C"],\n'
    + '      "remove": [\n'
    + '        {"newsletter": "Newsletter B", "key": "key in B"},\n'
    + '        {"newsletter": "Newsletter C", "key": "key in C"}\n'
    + '      ]\n'
    + '    }\n'
    + '  ]\n'
    + '}\n\n'
    + 'If there are no duplicates, return {"duplicate_groups": []}.';

  var text;
  try {
    text = callClaude(prompt);
  } catch (e) {
    Logger.log('Dedup call failed, skipping dedup: ' + e.message);
    return summaries;
  }

  var parsed;
  try {
    var cleaned = text.trim();
    if (cleaned.indexOf('```') === 0) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }
    parsed = JSON.parse(cleaned);
  } catch (e) {
    Logger.log('Dedup JSON parse failed, skipping dedup. Raw:\n' + text);
    return summaries;
  }

  var groups = (parsed && parsed.duplicate_groups) || [];
  if (groups.length === 0) {
    Logger.log('No cross-newsletter duplicates found.');
    return summaries;
  }

  // Index summaries by name for quick lookup
  var byName = {};
  for (var i = 0; i < summaries.length; i++) {
    byName[summaries[i].name] = summaries[i];
  }

  for (var g = 0; g < groups.length; g++) {
    var grp = groups[g];
    var canonical = byName[grp.canonical_newsletter];
    if (canonical && canonical.items) {
      for (var ci = 0; ci < canonical.items.length; ci++) {
        if (canonical.items[ci].key === grp.canonical_key) {
          var also = (grp.also_covered_in || []).filter(function(n) {
            return n && n !== grp.canonical_newsletter;
          });
          if (also.length > 0) {
            canonical.items[ci].text = (canonical.items[ci].text || '').replace(/\s+$/, '')
              + ' (also covered in ' + also.join(', ') + ')';
          }
          break;
        }
      }
    }

    var removes = grp.remove || [];
    for (var r = 0; r < removes.length; r++) {
      var target = byName[removes[r].newsletter];
      if (target && target.items) {
        target.items = target.items.filter(function(it) {
          return it.key !== removes[r].key;
        });
      }
    }
  }

  Logger.log('Applied ' + groups.length + ' dedup group(s).');
  return summaries;
}

// ── Assemble HTML Digest ────────────────────────────────────────────────────
function assembleDigest(summaries, dateRange, now) {
  var substantive = summaries.filter(function(s) {
    return !s.skippable && s.items && s.items.length > 0;
  });
  var skippable = summaries.filter(function(s) {
    return s.skippable || !s.items || s.items.length === 0;
  });

  var h = '<div style="font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif; '
        + 'max-width: 680px; margin: 0 auto; color: #1a1a1a; font-size: 15px; line-height: 1.65;">';

  // Preamble
  var fullDate = Utilities.formatDate(now || new Date(), CONFIG.TIMEZONE, 'EEEE, MMMM d, yyyy');
  h += '<div style="margin-bottom: 28px;">';
  h += '<h1 style="font-size: 22px; margin: 0 0 4px 0;">\ud83d\udcf0 Daily Reading Brief</h1>';
  h += '<p style="margin: 0; color: #666; font-size: 14px;">' + esc(fullDate) + '</p>';
  h += '<p style="margin: 2px 0 0 0; color: #666; font-size: 14px;">'
     + substantive.length + ' newsletter' + (substantive.length === 1 ? '' : 's') + ' summarized</p>';
  if (dateRange) {
    h += '<p style="margin: 6px 0 0 0; color: #888; font-style: italic; font-size: 14px;">'
       + 'Weekend edition, covering ' + esc(dateRange) + '</p>';
  }
  h += '</div>';
  h += '<hr style="border: none; border-top: 1px solid #e5e5e5; margin: 0 0 28px 0;">';

  for (var i = 0; i < substantive.length; i++) {
    var s = substantive[i];
    var parenthetical = (s.author_or_edition && s.author_or_edition.trim())
      ? s.author_or_edition.trim()
      : '';
    // Avoid duplication: if the parenthetical is just the newsletter name, drop it
    if (parenthetical && parenthetical.toLowerCase() === (s.name || '').toLowerCase()) {
      parenthetical = '';
    }
    var headerText = esc(s.name || '');
    if (parenthetical) {
      headerText += ' (' + esc(parenthetical) + ')';
    }

    h += '<div style="margin-bottom: 32px;">';
    h += '<p style="margin: 0 0 2px 0; font-size: 17px;">';
    h += '<strong>' + headerText + '</strong>';
    if (s.email_link) {
      h += ' <a href="' + esc(s.email_link) + '" style="text-decoration: none; color: #1a1a1a;" title="Open original email">\u2197</a>';
    }
    h += '</p>';

    if (s.tagline) {
      h += '<p style="margin: 0 0 12px 0; color: #777; font-size: 14px;">'
         + esc(s.tagline) + '</p>';
    }

    h += '<ul style="margin: 0; padding-left: 22px;">';
    for (var j = 0; j < s.items.length; j++) {
      var item = s.items[j];
      h += '<li style="margin-bottom: 10px;">';
      h += renderInlineBold(item.text || '');
      if (item.link) {
        h += ' <a href="' + esc(item.link) + '" style="color: #2563eb;">[Link]</a>';
      }
      h += '</li>';
    }
    h += '</ul>';

    h += '</div>';
    if (i < substantive.length - 1) {
      h += '<hr style="border: none; border-top: 1px solid #e5e5e5; margin: 0 0 28px 0;">';
    }
  }

  if (skippable.length > 0) {
    h += '<hr style="border: none; border-top: 1px solid #e5e5e5; margin: 24px 0;">';
    h += '<h3 style="font-size: 15px; color: #888; margin: 0 0 8px 0;">Skippable</h3>';
    h += '<ul style="margin: 0; padding-left: 20px; color: #666; font-size: 14px;">';
    for (var k = 0; k < skippable.length; k++) {
      h += '<li style="margin-bottom: 4px;">';
      h += '<strong>' + esc(skippable[k].name) + '</strong>: '
         + esc(skippable[k].skip_reason || 'No substantive content.');
      h += '</li>';
    }
    h += '</ul>';
  }

  // Outro
  h += '<hr style="border: none; border-top: 1px solid #e5e5e5; margin: 32px 0 12px 0;">';
  h += '<p style="color: #999; font-size: 12px; margin: 0;">'
     + 'Generated automatically. Source newsletters marked as read.</p>';

  h += '</div>';
  return h;
}

// Render text with **markdown bold** to <strong>, HTML-escaping the rest.
function renderInlineBold(text) {
  if (!text) return '';
  var safe = esc(text);
  // Match **phrase** non-greedy, phrase must not start or end with whitespace
  return safe.replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<strong>$1</strong>');
}

// ── Send Email ──────────────────────────────────────────────────────────────
// Uses the advanced Gmail API (not GmailApp.sendEmail) so we can construct
// the raw MIME message ourselves, guaranteeing proper RFC 2047 encoding of
// non-ASCII subjects (emojis, em dashes) and correct UTF-8 body encoding.
function sendDigest(htmlBody, subject) {
  var recipient = getRecipientEmail();
  var encodedSubject = encodeMimeSubject(subject);

  // Base64-encode the HTML body (UTF-8) and wrap to 76-char lines per RFC 5322.
  var bodyB64 = Utilities.base64Encode(htmlBody, Utilities.Charset.UTF_8);
  var wrappedBody = bodyB64.match(/.{1,76}/g).join('\r\n');

  var rawMessage = [
    'To: ' + recipient,
    'From: "Reading Brief" <' + recipient + '>',
    'Subject: ' + encodedSubject,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrappedBody
  ].join('\r\n');

  // Gmail API wants base64url-encoded raw message, no padding.
  var encodedRaw = Utilities.base64EncodeWebSafe(rawMessage).replace(/=+$/, '');

  Gmail.Users.Messages.send({ raw: encodedRaw }, 'me');
  Logger.log('Sent: ' + subject);
  stripDigestLabel(subject);
}

// RFC 2047 B-encoding for mail subjects containing non-ASCII characters.
// Returns the subject unchanged if it is pure ASCII.
function encodeMimeSubject(subject) {
  if (/^[\x00-\x7F]*$/.test(subject)) return subject;
  var b64 = Utilities.base64Encode(subject, Utilities.Charset.UTF_8);
  return '=?UTF-8?B?' + b64 + '?=';
}

// ── Strip "Newsletters" label from the digest itself ────────────────────────
// Gmail filters often auto-apply the Newsletters label to the digest because
// it's sent from self-to-self. Remove it so the digest stays in plain Inbox.
function stripDigestLabel(subject) {
  var label = GmailApp.getUserLabelByName(CONFIG.LABEL);
  if (!label) return;

  // Give Gmail a moment to index the just-sent message
  Utilities.sleep(3000);

  var quoted = subject.replace(/"/g, '\\"');
  var query = 'from:me label:' + CONFIG.LABEL + ' subject:"' + quoted + '" newer_than:1d';
  try {
    var threads = GmailApp.search(query, 0, 5);
    if (threads.length === 0) {
      // Retry once after a longer wait in case indexing lagged
      Utilities.sleep(5000);
      threads = GmailApp.search(query, 0, 5);
    }
    for (var i = 0; i < threads.length; i++) {
      threads[i].removeLabel(label);
    }
    Logger.log('Stripped ' + CONFIG.LABEL + ' label from ' + threads.length + ' digest thread(s).');
  } catch (e) {
    Logger.log('Label strip failed: ' + e.message);
  }
}

// ── Mark Threads Read ───────────────────────────────────────────────────────
function markAsRead(threads) {
  var seen = {};
  var count = 0;
  for (var i = 0; i < threads.length; i++) {
    var id = threads[i].getId();
    if (!seen[id]) {
      seen[id] = true;
      threads[i].markRead();
      count++;
    }
  }
  Logger.log('Marked ' + count + ' threads as read.');
}

// ── Claude API ──────────────────────────────────────────────────────────────
function claudeRequest(userPrompt, apiKey) {
  return {
    url: CONFIG.API_URL,
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify({
      model: CONFIG.MODEL,
      max_tokens: CONFIG.MAX_TOKENS,
      messages: [{ role: 'user', content: userPrompt }]
    }),
    muteHttpExceptions: true
  };
}

function getApiKey() {
  var apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY not set. Go to Project Settings > Script Properties.');
  }
  return apiKey;
}

function isRetryable(status) {
  return status === 429 || status === 500 || status === 529;
}

// Parallel calls. Returns [{text} | {error}] in prompt order. Retries
// overloaded/rate-limited responses once.
function callClaudeMany(prompts) {
  var apiKey = getApiKey();
  var requests = prompts.map(function(p) { return claudeRequest(p, apiKey); });
  var responses = UrlFetchApp.fetchAll(requests);

  var retryIdx = [];
  for (var i = 0; i < responses.length; i++) {
    if (isRetryable(responses[i].getResponseCode())) retryIdx.push(i);
  }
  if (retryIdx.length > 0) {
    Logger.log('Retrying ' + retryIdx.length + ' call(s) in 10s...');
    Utilities.sleep(10000);
    var retried = UrlFetchApp.fetchAll(retryIdx.map(function(i) { return requests[i]; }));
    for (var r = 0; r < retryIdx.length; r++) responses[retryIdx[r]] = retried[r];
  }

  return responses.map(function(resp) {
    var status = resp.getResponseCode();
    if (status !== 200) {
      return { error: 'Claude API ' + status + ': ' + resp.getContentText() };
    }
    try {
      return { text: JSON.parse(resp.getContentText()).content[0].text };
    } catch (e) {
      return { error: 'Unreadable Claude response: ' + e.message };
    }
  });
}

function callClaude(userPrompt) {
  var out = callClaudeMany([userPrompt])[0];
  if (out.error) throw new Error(out.error);
  return out.text;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function formatSubject(date) {
  return '📰 Daily Reading Brief \u2014 '
       + Utilities.formatDate(date, CONFIG.TIMEZONE, 'MMMM d, yyyy');
}

function formatDateRange(start, end) {
  return Utilities.formatDate(start, CONFIG.TIMEZONE, 'MMMM d')
       + '\u2013'
       + Utilities.formatDate(end, CONFIG.TIMEZONE, 'MMMM d, yyyy');
}

// Extract display name from a "From" header like '"Author Name" <a@b.com>'
function extractSenderName(from) {
  if (!from) return '';
  var m = from.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/);
  if (m) return m[1].trim();
  // No angle brackets — strip email-like bits
  if (from.indexOf('@') !== -1) {
    return from.split('@')[0].trim();
  }
  return from.trim();
}

function esc(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Trigger Setup (run once) ────────────────────────────────────────────────
function setupTrigger() {
  // Remove any existing triggers for main()
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'main') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  ScriptApp.newTrigger('main')
    .timeBased()
    .everyDays(1)
    .atHour(CONFIG.TRIGGER_HOUR)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  Logger.log('Trigger created: daily at ~' + CONFIG.TRIGGER_HOUR + ':00 ET. '
           + 'Weekend runs exit early in main().');
}

// ── One-time catchup: April 16 ─────────────────────────────────────────────
// Delete this function after running it once.
function catchupApril16() {
  var afterDate  = new Date('2026-04-16T04:00:00Z'); // Apr 16, 00:00 ET
  var beforeDate = new Date('2026-04-17T04:00:00Z'); // Apr 17, 00:00 ET

  var dateStr = Utilities.formatDate(afterDate, CONFIG.TIMEZONE, 'yyyy/MM/dd');
  var query = 'label:' + CONFIG.LABEL + ' after:' + dateStr;
  Logger.log('Catchup query: ' + query);

  var threads = GmailApp.search(query);
  var results = [];
  var cutoffStart = afterDate.getTime();
  var cutoffEnd   = beforeDate.getTime();

  for (var i = 0; i < threads.length; i++) {
    var messages = threads[i].getMessages();
    var latest = messages[messages.length - 1];
    var msgTime = latest.getDate().getTime();
    if (msgTime >= cutoffStart && msgTime <= cutoffEnd) {
      results.push({ message: latest, thread: threads[i] });
    }
  }

  if (results.length === 0) {
    Logger.log('No newsletters found for April 16.');
    sendDigest('<p>No newsletters found for April 16.</p>',
               '\ud83d\udcf0 Daily Reading Brief \u2014 April 16, 2026 (catchup)');
    return;
  }

  Logger.log('Catchup: found ' + results.length + ' newsletters for April 16.');

  var summaries = [];
  for (var i = 0; i < results.length; i++) {
    var permalink = '';
    var originalSubject = '';
    try { permalink = results[i].thread.getPermalink(); } catch (_) {}
    try { originalSubject = results[i].message.getSubject() || ''; } catch (_) {}
    try {
      var summary = summarizeOne(results[i].message);
      summary.email_link = permalink;
      summary.tagline = originalSubject;
      summaries.push(summary);
    } catch (e) {
      Logger.log('Error summarizing "' + originalSubject + '": ' + e.message);
      summaries.push({
        name: originalSubject, sender: results[i].message.getFrom(),
        author_or_edition: '', email_link: permalink, tagline: originalSubject,
        items: [], skippable: true, skip_reason: 'Error during summarization'
      });
    }
  }

  summaries = deduplicateSummaries(summaries);

  var displayDate = new Date('2026-04-16T11:00:00Z');
  var html = assembleDigest(summaries, null, displayDate);
  var subject = '\ud83d\udcf0 Daily Reading Brief \u2014 April 16, 2026 (catchup)';
  sendDigest(html, subject);
  markAsRead(results.map(function(r) { return r.thread; }));

  Logger.log('Catchup done. Sent digest with ' + summaries.length + ' newsletters.');
}
