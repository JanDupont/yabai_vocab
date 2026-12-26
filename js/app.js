(() => {
  "use strict";

  const STORE_KEY = "yabai_vocab.v1";
  const OLD_STORE_KEY = "tango.v1"; // before the rename
  const LEARN_AHEAD = 20 * SRS.MIN; // show learning cards early when nothing else is due
  const DIR_LABEL = {
    je: "日本語 → EN", ej: "EN → 日本語",
    kr: "漢字 → Meaning", kw: "Meaning → 漢字",
    jr: "Read the word", jc: "Choose the kanji",
  };
  // Every word has two cards; the first one is learned first. Class kanji are recognised and
  // written, JLPT kanji are read in a word and picked from look-alikes.
  const WORD_DIRS = ["je", "ej"], KANJI_DIRS = ["kr", "kw"], JLPT_KANJI_DIRS = ["jr", "jc"];
  const dirsOf = (w) => (!w.kanji ? WORD_DIRS : w.jlpt ? JLPT_KANJI_DIRS : KANJI_DIRS);
  const OTHER_DIR = { je: "ej", ej: "je", kr: "kw", kw: "kr", jr: "jc", jc: "jr" };
  // The direction filter picks the first card, the second card or both. dirKey is where it's stored.
  const DECKS = {
    vocab: { lessons: LESSONS, dirs: WORD_DIRS, dirKey: "dir", unit: "words", newKey: "newWords", maxKey: "maxReviews" },
    kanji: { lessons: KANJI_LESSONS, dirs: KANJI_DIRS, dirKey: "kdir", unit: "kanji", newKey: "newKanji", maxKey: "maxKanjiReviews" },
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  // ---------- data ----------

  const WORDS = LESSONS.flatMap((l) => l.words);
  const KANJI = KANJI_LESSONS.flatMap((l) => l.words);
  const ALL_CARDS = [...WORDS, ...KANJI].flatMap((w) =>
    dirsOf(w).map((dir, slot) => ({ id: `${w.id}>${dir}`, word: w, dir, slot })));
  const LESSON_INDEX = new Map([...LESSONS, ...KANJI_LESSONS].map((l, i) => [l.id, i]));

  // ---------- storage ----------

  // cards, deleted (tombstones), settings and settingsMod are synced between devices;
  // filter stays per device.
  const DEFAULTS = {
    settings: { newWords: 10, newKanji: 2, maxReviews: 60, maxKanjiReviews: 20, furigana: true, romajiFront: false, autoSpeak: false, strokeCheck: true },
    filter: { excluded: [], dir: "both", deck: "vocab", kdir: "both" },
  };

  function load() {
    let data = null;
    try {
      data = JSON.parse(localStorage.getItem(STORE_KEY) || localStorage.getItem(OLD_STORE_KEY));
    } catch (e) { /* ignore */ }
    return normalize(data || {});
  }

  function normalize(data) {
    const { newPerDay, ...settings } = data.settings || {}; // old setting, replaced by newWords / newKanji
    return {
      cards: data.cards || {},
      deleted: data.deleted || {},
      settings: { ...DEFAULTS.settings, ...settings },
      settingsMod: data.settingsMod || 0,
      filter: { ...DEFAULTS.filter, ...data.filter },
    };
  }

  let store = load();

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch (e) {
      toast("Could not save progress (storage unavailable)");
    }
  }

  function today() {
    return SRS.dayIndex(Date.now());
  }

  // What was already done today in one deck. Counted from the cards themselves, so it stays right
  // when several devices sync.
  function doneToday(kanji) {
    const t = today();
    const words = new Set(); // words seen for the first time
    let second = 0;          // second cards added to words from earlier days
    let reviews = 0;
    for (const [id, s] of Object.entries(store.cards)) {
      if (/^J?K:/.test(id) !== kanji) continue;
      if (SRS.dayIndex(s.first || 0) !== t) {
        if (SRS.dayIndex(s.last || 0) === t) reviews++;
        continue;
      }
      const at = id.lastIndexOf(">");
      const sib = store.cards[`${id.slice(0, at)}>${OTHER_DIR[id.slice(at + 1)]}`];
      if (sib && SRS.dayIndex(sib.first || 0) < t) second++;
      else words.add(id.slice(0, at));
    }
    return { words, second, reviews };
  }

  // All progress changes go through these two, so sync sees them.
  function setCard(id, state) {
    store.cards[id] = { ...state, mod: Date.now() };
    delete store.deleted[id];
    changed();
  }

  function removeCard(id) {
    delete store.cards[id];
    store.deleted[id] = Date.now();
    changed();
  }

  function changed() {
    save();
    Sync.changed();
  }

  // ---------- queue ----------

  function eligibleCards(filter = store.filter) {
    const excluded = new Set(filter.excluded);
    const kanji = filter.deck === "kanji";
    const deck = DECKS[filter.deck];
    const dir = filter[deck.dirKey];
    return ALL_CARDS.filter(
      (c) =>
        !!c.word.kanji === kanji &&
        !excluded.has(c.word.lesson) &&
        (dir === "both" || dir === deck.dirs[c.slot])
    );
  }

  function newOrder(a, b) {
    return (
      (LESSON_INDEX.get(a.word.lesson) - LESSON_INDEX.get(b.word.lesson)) ||
      (a.word.order - b.word.order) ||
      (a.slot - b.slot)
    );
  }

  // The second card of a word unlocks the day after its first card was remembered in a review on a
  // later day than it was learned. (Learning alone ends with an interval of 1 day; Easy on the
  // first day gives more, so the day has to be checked as well.)
  function isRemembered(s) {
    const last = SRS.dayIndex(s.last || 0);
    return s.step < 0 && s.ivl >= 2 && last > SRS.dayIndex(s.first || 0) && last < today();
  }

  // Two daily limits per deck keep the workload steady: new words and reviews. When more reviews
  // are due than the limit allows, no new words are added until the rest has been caught up.
  function buildQueue(now = Date.now(), filter = store.filter) {
    const t = today();
    const deck = DECKS[filter.deck];
    const both = filter[deck.dirKey] === "both";
    const limit = store.settings[deck.newKey];
    const maxReviews = store.settings[deck.maxKey] || Infinity; // 0 = no limit
    const done = doneToday(filter.deck === "kanji");

    const learn = [], due = [];
    const unseen = []; // cards of words that haven't been started
    const second = []; // the other card of a word from an earlier day
    const started = []; // the other card of a kanji started today
    let locked = 0;    // second cards whose first card hasn't been remembered yet
    for (const c of eligibleCards(filter)) {
      const s = store.cards[c.id];
      if (s) {
        if (s.step >= 0) learn.push(c);
        else if (s.due <= now) due.push(c);
        continue;
      }
      // With both directions, the second card waits for the first (isRemembered). Only class kanji
      // have both cards (recognise, write) from the start.
      const wait = both && c.slot === 1 && !(c.word.kanji && !c.word.jlpt);
      const sib = store.cards[`${c.word.id}>${OTHER_DIR[c.dir]}`];
      if (!sib) { if (!wait) unseen.push(c); }
      else if (wait && !isRemembered(sib)) locked++;
      else if (SRS.dayIndex(sib.first || 0) < t) second.push(c);
      else started.push(c);
    }

    const paused = due.length + done.reviews > maxReviews;
    unseen.sort(newOrder);
    second.sort(newOrder);
    const words = new Set();
    const wordsLeft = Math.max(0, limit - done.words.size);
    const firstCards = unseen.filter((c) => {
      if (words.size < wordsLeft) words.add(c.word.id);
      return words.has(c.word.id);
    });
    const fresh = paused ? started
      : [...started, ...firstCards, ...second.slice(0, Math.max(0, limit - done.second))].sort(newOrder);

    learn.sort((a, b) => store.cards[a.id].due - store.cards[b.id].due);
    due.sort((a, b) => store.cards[a.id].due - store.cards[b.id].due); // the longest overdue first
    const review = due.slice(0, Math.max(0, maxReviews - done.reviews));
    return {
      learn,
      learnDue: learn.filter((c) => store.cards[c.id].due <= now),
      review,
      fresh,
      locked,
      paused,
      waiting: due.length - review.length,          // due, but over today's limit
      limitReached: !paused && wordsLeft === 0 && unseen.length > 0,
    };
  }

  function pickNext(q, now, lastId) {
    const notLast = (arr) => arr.find((c) => c.id !== lastId) || arr[0];
    if (q.learnDue.length) {
      // don't show the exact same card twice in a row if something else is waiting
      const alt = q.learnDue.find((c) => c.id !== lastId);
      if (alt) return alt;
      if (!q.review.length && !q.fresh.length) return q.learnDue[0];
    }
    const pool = q.review.length + q.fresh.length;
    if (pool) {
      const useReview = Math.random() < q.review.length / pool;
      if (useReview) {
        const choices = q.review.filter((c) => c.id !== lastId);
        const arr = choices.length ? choices : q.review;
        return arr[Math.floor(Math.random() * arr.length)];
      }
      return notLast(q.fresh);
    }
    if (q.learn.length && store.cards[q.learn[0].id].due - now <= LEARN_AHEAD) {
      return notLast(q.learn.filter((c) => store.cards[c.id].due - now <= LEARN_AHEAD));
    }
    return null;
  }

  // ---------- session state ----------

  const session = {
    card: null,
    flipped: false,
    lastId: null,
    undo: [],
    timer: null,
    draw: null,       // drawing pad of the current "write the kanji" card
    ex: null,         // the word a JLPT kanji card is asked in
    wrong: false,     // "choose the kanji" was answered wrongly
  };

  // ---------- views ----------

  function show(view) {
    if (view !== "study" && !$("#view-study").hidden) Sync.flush(); // session over: upload now
    for (const v of ["home", "study", "words"]) $(`#view-${v}`).hidden = v !== view;
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.nav === (view === "study" ? "home" : view)));
    clearTimeout(session.timer);
    if (view === "home") renderHome();
    if (view === "words") renderWords();
    window.scrollTo(0, 0);
  }

  // ---------- home ----------

  function renderHome() {
    const q = buildQueue();
    $("#c-new").textContent = q.fresh.length;
    $("#c-learn").textContent = q.learn.length;
    $("#c-review").textContent = q.review.length;

    const deck = DECKS[store.filter.deck];
    renderDeckSeg();
    renderLessonChips(deck);

    const dir = store.filter[deck.dirKey];
    $("#dir-seg").innerHTML = dirOptions(deck)
      .map(([d, label]) => `<button data-dir="${d}" class="${d === dir ? "on" : ""}">${label}</button>`).join("");

    const total = q.learnDue.length + q.review.length + q.fresh.length;
    $("#btn-study").disabled = total === 0 && !(q.learn.length && store.cards[q.learn[0].id].due - Date.now() <= LEARN_AHEAD);
    const hints = [];
    if (eligibleCards().length === 0) hints.push("No cards match the current selection.");
    else if (total === 0) hints.push("All done for now.", nextDueText(q));
    hints.push(...limitTexts(q));
    $("#home-hint").textContent = hints.filter(Boolean).join(" ");

    renderProgress();
  }

  // The lists of a deck under their headings: [["Lessons", [...]], ["JLPT", [...]]]
  function groupsOf(deck) {
    const groups = new Map();
    for (const l of deck.lessons) groups.set(l.group, [...(groups.get(l.group) || []), l]);
    return [...groups];
  }

  function setExcluded(ids, exclude) {
    const ex = new Set(store.filter.excluded);
    for (const id of ids) exclude ? ex.add(id) : ex.delete(id);
    store.filter.excluded = [...ex];
    save();
    renderHome();
  }

  function renderLessonChips(deck) {
    const wrap = $("#lesson-groups");
    wrap.innerHTML = "";
    const isOn = (l) => !store.filter.excluded.includes(l.id);
    for (const [group, lessons] of groupsOf(deck)) {
      const anyOn = lessons.some(isOn);
      const field = document.createElement("div");
      field.className = "field";
      field.innerHTML = `<div class="field-head"><div class="field-label">${esc(group)}</div>
        <button class="link-btn" aria-label="${anyOn ? "Deselect" : "Select"} all in ${esc(group)}">${anyOn ? "None" : "All"}</button></div>
        <div class="chips"></div>`;
      field.querySelector(".link-btn").onclick = () => setExcluded(lessons.map((l) => l.id), anyOn);
      for (const l of lessons) {
        const b = document.createElement("button");
        b.className = "chip";
        b.classList.toggle("on", isOn(l));
        b.setAttribute("aria-pressed", isOn(l));
        b.innerHTML = `<b>${esc(l.label)}</b><span>${l.words.length} ${deck.unit}</span>`;
        b.onclick = () => setExcluded([l.id], isOn(l));
        field.querySelector(".chips").appendChild(b);
      }
      wrap.appendChild(field);
    }
  }

  function dirOptions(deck) {
    if (deck === DECKS.vocab) return [["je", DIR_LABEL.je], ["ej", DIR_LABEL.ej], ["both", "Both"]];
    // the second card is writing for class kanji and choosing for JLPT kanji
    const on = new Set(deck.lessons.filter((l) => !store.filter.excluded.includes(l.id)).map((l) => l.group));
    const second = on.size === 1 ? (on.has("JLPT") ? "Choose" : "Write") : "Write / Choose";
    return [["kr", "Read"], ["kw", second], ["both", "Both"]];
  }

  // Why there is nothing (more) to learn right now
  function limitTexts(q) {
    const deck = DECKS[store.filter.deck];
    const out = [];
    if (q.paused) {
      out.push(q.waiting
        ? `${q.waiting} more review${q.waiting > 1 ? "s" : ""} will wait for the next days, and new ${deck.unit} are paused until you've caught up.`
        : `New ${deck.unit} are paused until you've caught up with your reviews.`);
    } else if (q.limitReached) {
      out.push(`That's today's ${store.settings[deck.newKey]} new ${deck.unit}.`);
    }
    if (q.locked) out.push(lockedText(q.locked));
    return out;
  }

  function lockedText(n) {
    const name = store.filter.deck === "kanji" ? DIR_LABEL.jc : DIR_LABEL.ej;
    return `${n} “${name}” card${n > 1 ? "s" : ""} will unlock the day after you remember the first side in a review.`;
  }

  // Deck switch (home and word list), with the number of cards waiting in each deck.
  function renderDeckSeg() {
    const now = Date.now();
    $$("[data-deck]").forEach((b) => {
      const q = buildQueue(now, { ...store.filter, deck: b.dataset.deck });
      const due = q.learnDue.length + q.review.length + q.fresh.length;
      b.classList.toggle("on", b.dataset.deck === store.filter.deck);
      b.innerHTML = `${b.dataset.label}${due ? ` <span class="seg-count">${due}</span>` : ""}`;
    });
  }

  function nextDueText(q) {
    const now = Date.now();
    if (q.learn.length) {
      const d = store.cards[q.learn[0].id].due - now;
      return `Learning cards come back in ${SRS.formatDelta(Math.max(0, d))}.`;
    }
    const t = today();
    let tomorrow = 0, soonest = Infinity;
    for (const c of eligibleCards()) {
      const s = store.cards[c.id];
      if (!s || s.step >= 0) continue;
      const d = SRS.dayIndex(s.due);
      if (d <= t + 1) tomorrow++;
      soonest = Math.min(soonest, d);
    }
    tomorrow = Math.min(tomorrow, store.settings[DECKS[store.filter.deck].maxKey] || Infinity);
    if (tomorrow) return `${tomorrow} review${tomorrow > 1 ? "s" : ""} due tomorrow.`;
    if (soonest < Infinity) return `Next review in ${soonest - t} days.`;
    return "";
  }

  function renderProgress() {
    let html = "";
    for (const [group, lessons] of groupsOf(DECKS[store.filter.deck])) {
      html += `<div class="field-label progress-group">${esc(group)}</div>`;
      for (const l of lessons) {
        const counts = { new: 0, learning: 0, young: 0, mature: 0 };
        for (const w of l.words) for (const dir of dirsOf(w)) counts[SRS.status(store.cards[`${w.id}>${dir}`])]++;
        html += `<div class="progress-row">
          <div class="progress-label"><b>${esc(l.label)}</b><span>${esc(l.title)}</span></div>
          ${bar(counts)}</div>`;
      }
    }
    $("#lesson-progress").innerHTML = html;
  }

  function bar(counts) {
    const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
    const known = counts.young + counts.mature;
    const seg = (k) => counts[k] ? `<i class="st-${k}" style="width:${(counts[k] / total) * 100}%" title="${k}: ${counts[k]}"></i>` : "";
    return `<div class="progress-line">
      <div class="progress-bar">${seg("mature")}${seg("young")}${seg("learning")}${seg("new")}</div>
      <span class="progress-num">${Math.round((known / total) * 100)}%</span>
    </div>`;
  }

  // ---------- study ----------

  function startStudy() {
    session.undo = [];
    session.lastId = null;
    show("study");
    next();
  }

  function next() {
    clearTimeout(session.timer);
    const now = Date.now();
    const q = buildQueue(now);
    const card = pickNext(q, now, session.lastId);
    if (!card) scheduleWake(q, now);
    $("#study-counts").innerHTML = `<span class="n-new" title="New">${q.fresh.length}</span>
      <span class="n-learn" title="Learning">${q.learn.length}</span>
      <span class="n-review" title="Review">${q.review.length}</span>`;
    $("#btn-undo").disabled = session.undo.length === 0;
    session.card = card;
    session.flipped = false;

    $("#card-area").hidden = !card;
    $("#done").hidden = !!card;
    if (!card) return renderDone();
    renderCard(card);
  }

  function scheduleWake(q, now) {
    if (!q.learn.length) return;
    const wait = store.cards[q.learn[0].id].due - LEARN_AHEAD - now;
    session.timer = setTimeout(() => { if (!$("#view-study").hidden && !session.card) next(); }, Math.max(1000, wait + 500));
  }

  function renderDone() {
    Sync.flush();
    const q = buildQueue();
    $("#done").innerHTML = `
      <div class="done-icon">✓</div>
      <h2>お疲れさまでした！</h2>
      <p>You're done for now. ${esc(nextDueText(q))}</p>
      ${limitTexts(q).map((t) => `<p class="hint">${esc(t)}</p>`).join("")}
      <div class="actions center">
        <button class="btn btn-primary" data-nav="home">Back home</button>
      </div>`;
  }

  const SPEAK_BUTTON = `<button class="speak" data-speak title="Listen (S)" aria-label="Listen">
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg></button>`;

  function renderCard(card) {
    const w = card.word;
    const s = store.cards[card.id];
    const cardEl = $("#card");
    const scene = cardEl.parentElement;
    // snap back to the front without animating the flip, then replay the entry animation
    cardEl.style.transition = "none";
    cardEl.classList.remove("flipped");
    scene.classList.remove("enter");
    void cardEl.offsetWidth;
    cardEl.style.transition = "";
    scene.classList.add("enter");
    session.draw = null;
    session.ex = null;
    session.wrong = false;

    const status = SRS.status(s);
    const meta = `
      <div class="card-meta">
        <span class="tag">${esc(w.label)}${w.s ? " · " + esc(w.s) : ""}</span>
        <span class="tag dir">${DIR_LABEL[card.dir]}</span>
        <span class="tag st st-${status}">${status}</span>
      </div>`;

    const reading = w.kana ? `<div class="kana">${esc(w.kana)}</div>` : "";
    const romaji = `<div class="romaji">${esc(w.ro)}</div>`;
    const note = w.note ? `<div class="note">${esc(w.note)}</div>` : "";
    const alt = w.alt ? `<div class="note alt">${esc(w.alt)}</div>` : "";
    const jpBlock = (withReading, withRomaji) =>
      `<div class="jp-block">${withReading ? reading : ""}<div class="jp">${esc(w.jp)}</div>${withRomaji ? romaji : ""}</div>`;
    if (w.jlpt) {
      renderJlptKanjiCard(card, meta, s);
    } else if (w.kanji) {
      renderKanjiCard(card, meta);
    } else {
      $("#card-front").innerHTML = card.dir === "je"
        ? `${meta}<div class="card-body">${jpBlock(store.settings.furigana, store.settings.romajiFront)}${note}</div>
          <div class="card-foot">What does it mean?</div>`
        : `${meta}<div class="card-body"><div class="en big">${esc(w.en)}</div></div>
          <div class="card-foot">How do you say it in Japanese?</div>`;
      $("#card-back").innerHTML = `${meta}<div class="card-body">
          ${jpBlock(true, true)}${alt}${note}
          <div class="divider"></div>
          <div class="en">${esc(w.en)}</div>
        </div>${SPEAK_BUTTON}`;
    }
    $("#btn-flip").hidden = false;
    $("#btn-flip-label").textContent = card.dir === "jc" ? "I don't know" : "Show answer";
    $("#rate-buttons").hidden = true;
    $("#btn-continue").hidden = true;

    const pv = SRS.preview(s, Date.now());
    $$("#rate-buttons .rate").forEach((b) => (b.querySelector(".rate-ivl").textContent = pv[b.dataset.rate]));
  }

  // JLPT kanji cards are always asked in a word, like in the test. "jr" shows the word (食べる) and
  // asks for reading and meaning; "jc" shows the kana and asks to pick the right spelling among
  // look-alikes. Every successful review moves on to the next word of the kanji (state field `w`).
  function renderJlptKanjiCard(card, meta, state) {
    const w = card.word;
    const ex = w.ex[(state?.w || 0) % w.ex.length];
    session.ex = ex;
    const word = (k, cls) => esc(ex.jp).replace(w.k, `<span class="${cls}">${esc(k)}</span>`);

    if (card.dir === "jr") {
      $("#card-front").innerHTML = `${meta}<div class="card-body">
          <div class="jp-block"><div class="jp">${word(w.k, "k-hit")}</div></div></div>
        <div class="card-foot">How do you read it, and what does it mean?</div>`;
    } else {
      const options = shuffle([w.k, ...shuffle([...w.sim]).slice(0, 3)]);
      $("#card-front").innerHTML = `${meta}<div class="card-body">
          <div class="jp-block"><div class="jp jp-kana">${esc(ex.kana)}</div></div>
          <div class="en">${esc(ex.en)}</div>
          <div class="choices">${options.map((k, i) =>
            `<button class="choice" data-choice="${esc(k)}"><kbd>${i + 1}</kbd><span>${word(k, "")}</span></button>`).join("")}</div>
        </div>
        <div class="card-foot">Which spelling is right?</div>`;
    }

    const list = (a) => (a && a.length ? a.map(esc).join("、") : "–");
    const others = w.ex.filter((x) => x !== ex);
    $("#card-back").innerHTML = `${meta}<div class="card-body">
        <div class="pad-msg" id="choice-result"></div>
        <div class="jp-block"><div class="kana">${esc(ex.kana)}</div><div class="jp">${word(w.k, "k-hit")}</div></div>
        <div class="en">${esc(ex.en)}</div>
        <div class="kanji-info">
          <div class="kanji-info-k">${esc(w.k)}</div>
          <div>
            <div class="kanji-info-en">${esc(w.en)}</div>
            <div class="readings">
              <div><span class="rd-label">KUN</span><span>${list(w.kun)}</span></div>
              <div><span class="rd-label">ON</span><span>${list(w.on)}</span></div>
            </div>
          </div>
        </div>
        ${exampleList(others)}
      </div>${SPEAK_BUTTON}`;
  }

  function exampleList(ex) {
    return ex.length ? `<ul class="examples">${ex.map((x) =>
      `<li><span class="ex-jp">${esc(x.jp)}</span><span class="ex-kana">${esc(x.kana)}</span><span class="ex-en">${esc(x.en)}</span></li>`).join("")}</ul>` : "";
  }

  // Mark the tapped spelling, then turn the card.
  function choose(k) {
    const card = session.card;
    if (!card || session.flipped || $(".choice.right")) return;
    const right = k === card.word.k;
    session.wrong = !right;
    $$(".choice").forEach((b) => {
      b.disabled = true;
      if (b.dataset.choice === card.word.k) b.classList.add("right");
      else if (b.dataset.choice === k) b.classList.add("wrong");
    });
    const result = $("#choice-result");
    result.textContent = right ? "Right!" : `You chose ${session.ex.jp.replace(card.word.k, k)}`;
    result.dataset.right = right;
    session.timer = setTimeout(flip, right ? 500 : 1100);
  }

  // Kanji cards: "kr" shows the kanji and asks for meaning and readings,
  // "kw" shows meaning and readings and asks you to draw the kanji.
  function renderKanjiCard(card, meta) {
    const w = card.word;
    const strokes = STROKES[w.k];
    const list = (a) => (a && a.length ? a.map(esc).join("、") : "–");
    const readings = `<div class="readings">
        <div><span class="rd-label">KUN</span><span>${list(w.kun)}</span></div>
        <div><span class="rd-label">ON</span><span>${list(w.on)}</span></div>
      </div>`;
    const examples = exampleList(w.ex || []);
    const model = Draw.diagram(strokes) || `<div class="jp kanji-big">${esc(w.k)}</div>`;
    const answer = `<div class="en">${esc(w.en)}</div>${readings}${examples}`;

    if (card.dir === "kr") {
      $("#card-front").innerHTML = `${meta}<div class="card-body"><div class="jp kanji-big">${esc(w.k)}</div></div>
        <div class="card-foot">Meaning, KUN and ON reading?</div>`;
      $("#card-back").innerHTML = `${meta}<div class="card-body">${model}${answer}</div>`;
      return;
    }

    const check = store.settings.strokeCheck && !!strokes;
    $("#card-front").innerHTML = `${meta}<div class="card-body">
        <div class="en big">${esc(w.en)}</div>${readings}
        <div class="pad-wrap">
          <div id="pad"></div>
          <div class="pad-tools">
            <button class="btn btn-ghost btn-sm" data-pad="undo">Undo stroke</button>
            <button class="btn btn-ghost btn-sm" data-pad="clear">Clear</button>
            ${check ? `<button class="btn btn-ghost btn-sm" data-pad="hint">Hint</button>` : ""}
          </div>
          <div class="pad-msg" id="pad-msg"></div>
        </div>
      </div>
      <div class="card-foot">${check ? "Draw the kanji, stroke by stroke." : "Draw the kanji, then check it yourself."}</div>`;
    $("#card-back").innerHTML = `${meta}<div class="card-body">
        <div id="kw-model">${model}</div><div class="pad-msg" id="kw-result"></div>${answer}</div>`;

    session.draw = Draw.create($("#pad"), {
      strokes,
      check,
      onMessage: (text) => ($("#pad-msg").textContent = text),
      onDone: () => setTimeout(() => { if (session.card === card) flip(); }, 500),
    });
  }

  // What happened on the pad, shown on the answer side.
  function showDrawResult() {
    const r = session.draw.result();
    const n = (count, word) => `${count} ${word}${count === 1 ? "" : (word === "miss" ? "es" : "s")}`;
    let text;
    if (r.check) {
      text = `${n(r.misses, "miss")} · ${n(r.hints, "hint")}`;
      if (!r.finished) text = `Stopped at stroke ${r.done} of ${r.total} · ${text}`;
    } else if (r.drawn.length) {
      $("#kw-model").innerHTML = Draw.diagram(STROKES[session.card.word.k], r.drawn) || $("#kw-model").innerHTML;
      text = `You drew ${n(r.drawn.length, "stroke")}${r.total ? ` · the kanji has ${r.total}` : ""}`;
    } else {
      text = "Nothing drawn";
    }
    $("#kw-result").textContent = text;
  }

  function flip() {
    if (!session.card || session.flipped) return;
    clearTimeout(session.timer);
    session.flipped = true;
    // turning a "choose" card without picking anything counts as not known
    if (session.card.dir === "jc" && !$(".choice.right")) session.wrong = true;
    if (session.draw) showDrawResult();
    $("#card").classList.add("flipped");
    $("#btn-flip").hidden = true;
    $("#rate-buttons").hidden = session.wrong;
    $("#btn-continue").hidden = !session.wrong;
    if (store.settings.autoSpeak) speak(session.card.word);
  }

  function rate(rating) {
    const card = session.card;
    if (!card || !session.flipped) return;
    if (session.wrong) rating = "again";
    const now = Date.now();
    const prev = store.cards[card.id];
    session.undo.push({ id: card.id, prev });
    const ns = SRS.schedule(prev, rating, now);
    if (!prev) ns.first = now;
    if (card.word.jlpt && ns.step < 0) ns.w = (ns.w || 0) + 1; // ask the next word next time
    setCard(card.id, ns);
    if (session.undo.length > 50) session.undo.shift();
    session.lastId = card.id;
    next();
  }

  function undo() {
    const u = session.undo.pop();
    if (!u) return;
    if (u.prev) setCard(u.id, u.prev);
    else removeCard(u.id);
    const card = ALL_CARDS.find((c) => c.id === u.id);
    next();
    // show the undone card again, regardless of what the queue would pick
    clearTimeout(session.timer);
    session.card = card;
    session.flipped = false;
    $("#card-area").hidden = false;
    $("#done").hidden = true;
    renderCard(card);
    toast("Undone");
  }

  // ---------- speech (built-in browser TTS, no dependency) ----------

  let jaVoice;
  function speak(word) {
    const kana = word.kanji ? session.ex?.kana : word.kana || word.jp; // class kanji have no single reading
    if (!("speechSynthesis" in window) || !kana) return;
    const text = kana.split("・")[0].replace(/[～〜~\-\[\]()（）]/g, "");
    if (!jaVoice) jaVoice = speechSynthesis.getVoices().find((v) => v.lang.startsWith("ja"));
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP";
    if (jaVoice) u.voice = jaVoice;
    u.rate = 0.9;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  // ---------- word list ----------

  function renderWords() {
    const deck = DECKS[store.filter.deck];
    const kanji = store.filter.deck === "kanji";
    renderDeckSeg();
    const sel = $("#word-lesson");
    if (sel.dataset.listsOf !== store.filter.deck) {
      sel.dataset.listsOf = store.filter.deck;
      sel.innerHTML = `<option value="">All lists</option>` + groupsOf(deck).map(([group, lessons]) => `<optgroup label="${esc(group)}">${
        lessons.map((l) => `<option value="${esc(l.id)}">${esc(l.title)}</option>`).join("")}</optgroup>`).join("");
    }
    const qText = $("#word-search").value.trim().toLowerCase();
    const lesson = sel.value;
    const now = Date.now();
    $("#words-table").classList.toggle("kanji", kanji);
    if (kanji) return renderKanjiList(qText, lesson, now);
    $("#word-head").innerHTML = `<tr><th>日本語</th><th>Romaji</th><th>English</th><th class="st-col" title="日本語 → English">JP→EN</th><th class="st-col" title="English → 日本語">EN→JP</th></tr>`;

    const rows = [];
    let n = 0, lastGroup = "";
    for (const w of WORDS) {
      if (lesson && w.lesson !== lesson) continue;
      if (qText && ![w.jp, w.kana, w.ro, w.en, w.note, w.alt].some((f) => f && f.toLowerCase().includes(qText))) continue;
      n++;
      const group = `${w.lesson} ${w.s || ""}`;
      if (group !== lastGroup) {
        rows.push(`<tr class="group"><td colspan="5">${esc(w.lesson)}${w.s ? " · " + esc(w.s) : ""}</td></tr>`);
        lastGroup = group;
      }
      rows.push(`<tr>
        <td class="jp-cell"><span class="jp">${esc(w.jp)}</span>${w.kana ? `<span class="kana">${esc(w.kana)}</span>` : ""}${w.alt ? `<span class="note alt">${esc(w.alt)}</span>` : ""}${w.note ? `<span class="note">${esc(w.note)}</span>` : ""}</td>
        <td class="ro-cell">${esc(w.ro)}</td>
        <td>${esc(w.en)}</td>
        <td class="st-col">${statusPill(store.cards[w.id + ">je"], now)}</td>
        <td class="st-col">${statusPill(store.cards[w.id + ">ej"], now)}</td>
      </tr>`);
    }
    $("#word-rows").innerHTML = rows.join("") || `<tr><td colspan="5" class="empty">No words found.</td></tr>`;
    $("#word-count").textContent = `${n} word${n === 1 ? "" : "s"}`;
  }

  function renderKanjiList(qText, lesson, now) {
    $("#word-head").innerHTML = `<tr><th>漢字</th><th>Meaning</th><th>Readings</th><th class="st-col">Read</th><th class="st-col">Write / Choose</th></tr>`;
    const rows = [];
    let n = 0, lastGroup = "";
    for (const w of KANJI) {
      if (lesson && w.lesson !== lesson) continue;
      const ex = (w.ex || []).flatMap((x) => [x.jp, x.kana, x.en]);
      if (qText && ![w.k, w.en, ...(w.kun || []), ...(w.on || []), ...ex].some((f) => f && f.toLowerCase().includes(qText))) continue;
      n++;
      if (w.lesson !== lastGroup) {
        rows.push(`<tr class="group"><td colspan="5">${w.jlpt ? "JLPT " : ""}${esc(w.label)}</td></tr>`);
        lastGroup = w.lesson;
      }
      rows.push(`<tr>
        <td class="jp-cell"><span class="jp kanji-cell">${esc(w.k)}</span></td>
        <td>${esc(w.en)}<span class="ex-line">${(w.ex || []).map((x) => esc(x.jp)).join("・")}</span></td>
        <td class="rd-cell">${(w.kun || []).map(esc).join("、")}<br>${(w.on || []).map(esc).join("、")}</td>
        <td class="st-col">${statusPill(store.cards[`${w.id}>${dirsOf(w)[0]}`], now)}</td>
        <td class="st-col">${statusPill(store.cards[`${w.id}>${dirsOf(w)[1]}`], now)}</td>
      </tr>`);
    }
    $("#word-rows").innerHTML = rows.join("") || `<tr><td colspan="5" class="empty">No kanji found.</td></tr>`;
    $("#word-count").textContent = `${n} kanji`;
  }

  function statusPill(s, now) {
    const st = SRS.status(s);
    let due = "";
    if (s) {
      if (s.due <= now) due = "due";
      else if (s.step >= 0) due = SRS.formatDelta(s.due - now);
      else {
        const days = SRS.dayIndex(s.due) - today();
        due = days <= 1 ? "tomorrow" : `in ${days}d`;
      }
    }
    return `<span class="pill st-${st}" title="${st}${s ? ` · interval ${s.ivl}d · ease ${s.ease.toFixed(2)} · lapses ${s.lapses}` : ""}">${st}${due ? ` · ${due}` : ""}</span>`;
  }

  // ---------- settings ----------

  const LIMIT_INPUTS = [["#set-new", "newWords"], ["#set-new-kanji", "newKanji"], ["#set-max", "maxReviews"], ["#set-max-kanji", "maxKanjiReviews"]];

  function openSettings() {
    for (const [id, key] of LIMIT_INPUTS) $(id).value = store.settings[key];
    $("#set-furigana").checked = store.settings.furigana;
    $("#set-romaji").checked = store.settings.romajiFront;
    $("#set-speak").checked = store.settings.autoSpeak;
    $("#set-strokes").checked = store.settings.strokeCheck;
    $("#settings").showModal();
  }

  function saveSettings() {
    const before = JSON.stringify(store.settings);
    for (const [id, key] of LIMIT_INPUTS) {
      const n = parseInt($(id).value, 10);
      store.settings[key] = Number.isFinite(n) && n >= 0 ? n : DEFAULTS.settings[key];
    }
    store.settings.furigana = $("#set-furigana").checked;
    store.settings.romajiFront = $("#set-romaji").checked;
    store.settings.autoSpeak = $("#set-speak").checked;
    store.settings.strokeCheck = $("#set-strokes").checked;
    if (JSON.stringify(store.settings) !== before) {
      store.settingsMod = Date.now();
      changed();
    }
    if (!$("#view-home").hidden) renderHome();
    if (!$("#view-study").hidden && session.card && !session.flipped) renderCard(session.card);
  }

  function exportData() {
    const blob = new Blob([JSON.stringify(store, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const d = new Date();
    a.download = `yabai-vocab-progress-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function importData(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data || typeof data.cards !== "object") throw new Error("bad file");
        if (!confirm("Replace your current progress with the imported file?")) return;
        // Stamp everything as changed now, so the import also wins on other devices.
        const now = Date.now();
        const imported = normalize(data);
        for (const id of Object.keys(store.cards)) if (!imported.cards[id]) imported.deleted[id] = now;
        for (const c of Object.values(imported.cards)) c.mod = now;
        imported.settingsMod = now;
        imported.filter = store.filter;
        store = imported;
        changed();
        toast("Progress imported");
        renderHome();
      } catch (e) {
        toast("That file doesn't look like a progress export");
      }
    };
    reader.readAsText(file);
  }

  // ---------- helpers ----------

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  let toastTimer;
  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.classList.remove("show");
      setTimeout(() => (t.hidden = true), 250);
    }, 1600);
  }

  // ---------- events ----------

  document.addEventListener("click", (e) => {
    const nav = e.target.closest("[data-nav]");
    if (nav) return show(nav.dataset.nav);
    const r = e.target.closest("[data-rate]");
    if (r) return rate(r.dataset.rate);
    const choice = e.target.closest("[data-choice]");
    if (choice) return choose(choice.dataset.choice);
    const pad = e.target.closest("[data-pad]");
    if (pad) return session.draw && session.draw[pad.dataset.pad]();
    const deck = e.target.closest("[data-deck]");
    if (deck) {
      store.filter.deck = deck.dataset.deck;
      save();
      return $("#view-words").hidden ? renderHome() : renderWords();
    }
    if (e.target.closest("[data-speak]")) {
      e.stopPropagation();
      return session.card && speak(session.card.word);
    }
  });

  $("#card").addEventListener("click", (e) => {
    // drawing on the pad or picking a spelling must not turn the card
    if (!e.target.closest(".pad-wrap") && session.card?.dir !== "jc") flip();
  });
  $("#btn-flip").addEventListener("click", flip);
  $("#btn-undo").addEventListener("click", undo);
  $("#btn-study").addEventListener("click", startStudy);

  $("#dir-seg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-dir]");
    if (!b) return;
    store.filter[DECKS[store.filter.deck].dirKey] = b.dataset.dir;
    save();
    renderHome();
  });
  $("#word-search").addEventListener("input", renderWords);
  $("#word-lesson").addEventListener("change", renderWords);

  $("#open-settings").addEventListener("click", openSettings);
  $("#settings").addEventListener("close", saveSettings);
  $("#btn-export").addEventListener("click", exportData);
  $("#btn-import").addEventListener("click", () => $("#import-file").click());
  $("#import-file").addEventListener("change", (e) => {
    if (e.target.files[0]) importData(e.target.files[0]);
    e.target.value = "";
  });
  $("#btn-reset").addEventListener("click", () => {
    if (!confirm("Reset ALL learning progress? This cannot be undone (export first if unsure).")) return;
    const now = Date.now();
    for (const id of Object.keys(store.cards)) store.deleted[id] = now;
    store.cards = {};
    changed();
    $("#settings").close();
    toast("Progress reset");
  });

  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if ($("#settings").open || e.target.matches("input, select, textarea")) return;
    if ($("#view-study").hidden) return;
    const k = e.key.toLowerCase();
    if (k === " " || k === "enter") {
      e.preventDefault();
      if (!session.flipped) flip();
      else if (k === " ") rate("good");
    } else if (["1", "2", "3", "4"].includes(k)) {
      if (session.flipped) rate(SRS.RATINGS[+k - 1]);
      else $$(".choice")[+k - 1]?.click();
    } else if (k === "z") {
      undo();
    } else if (k === "s" && session.card) {
      speak(session.card.word);
    } else if (k === "escape") {
      show("home");
    }
  });

  // Refresh counts when coming back to the tab later (e.g. next day)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (!$("#view-home").hidden) renderHome();
    else if (!$("#view-study").hidden && !session.card) next();
  });

  if ("speechSynthesis" in window) speechSynthesis.onvoiceschanged = () => (jaVoice = null);

  // ---------- sync ----------

  function applyRemote(merged) {
    store = { ...store, ...merged, settings: { ...DEFAULTS.settings, ...merged.settings } };
    save();
    if (!$("#view-home").hidden) renderHome();
    else if (!$("#view-words").hidden) renderWords();
    else if (!$("#view-study").hidden && !session.card) next();
  }

  function renderSyncStatus(st) {
    const ind = $("#sync-indicator");
    ind.hidden = !st.connected;
    ind.dataset.state = st.state;
    const ago = st.lastSync ? timeAgo(st.lastSync) : "never";
    const text = {
      off: "Not connected. Progress is only stored on this device.",
      ok: `Synced ${ago}.`,
      syncing: "Syncing…",
      pending: "New answers will sync at the end of the session.",
      offline: st.message,
      error: st.message,
    }[st.state] || "";
    ind.title = text;
    $("#sync-status").textContent = st.state === "off" && st.message ? st.message : text;
    $("#sync-status").dataset.state = st.state === "off" && st.message ? "error" : st.state;
    $("#sync-setup").hidden = st.connected;
    $("#sync-connected").hidden = !st.connected;
    const link = $("#sync-gist");
    link.href = Sync.gistUrl();
  }

  function timeAgo(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ts).toLocaleDateString();
  }

  async function connectSync() {
    const btn = $("#btn-sync-connect");
    btn.disabled = true;
    try {
      await Sync.connect($("#sync-token").value);
      $("#sync-token").value = "";
      toast("Sync connected");
    } catch (e) {
      /* status line shows the error */
    } finally {
      btn.disabled = false;
    }
  }

  $("#btn-sync-connect").addEventListener("click", connectSync);
  $("#sync-token").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); connectSync(); }
  });
  $("#btn-sync-now").addEventListener("click", () => Sync.sync());
  $("#btn-sync-disconnect").addEventListener("click", () => {
    if (confirm("Stop syncing on this device? Your progress stays here and on GitHub.")) Sync.disconnect();
  });
  $("#sync-indicator").addEventListener("click", () => Sync.sync());
  $("#open-settings").addEventListener("click", () => renderSyncStatus(Sync.status()));

  Sync.init({
    getData: () => store,
    applyRemote,
    onStatus: renderSyncStatus,
  });

  // ---------- offline support / installable app ----------

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  show("home");
})();
