// Lesson registry. Each data/Lxx.js file calls registerLesson(...).
// `group` is the heading the list appears under: "Lessons" (class lists) or "JLPT".
const LESSONS = [];

function registerLesson(id, title, words, group = "Lessons") {
  const seen = new Map();
  const list = words.map((w, i) => {
    // Stable id derived from lesson + word, so progress survives edits/reordering of the list.
    let wid = `${id}:${w.key || w.jp}`;
    const n = (seen.get(wid) || 0) + 1;
    seen.set(wid, n);
    if (n > 1) wid += `#${n}`;
    // The JLPT lists are in kana order, which would teach 青, 青い, 赤, 赤い ... back to back.
    // New words from them come in a mixed order that is the same on every device.
    return { ...w, id: wid, lesson: id, label: id, order: group === "JLPT" ? mixedOrder(wid) : i };
  });
  LESSONS.push({ id, label: id, title, group, words: list });
}

function mixedOrder(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return (h ^ (h >>> 13)) >>> 0;
}

// Kanji lists. Each data/Kxx-y.js file calls registerKanji(...).
// Entries are shaped like words (id, lesson, order), so the app can treat both alike.
const KANJI_LESSONS = [];

function registerKanji(id, title, kanji) {
  // The id doesn't contain the lesson, so a kanji can move between lessons and keep its progress.
  const list = kanji.map((k, i) => ({ ...k, id: `K:${k.k}`, jp: k.k, lesson: id, label: id, order: i, kanji: true }));
  KANJI_LESSONS.push({ id, label: id, title, group: "Lessons", words: list });
}

// JLPT kanji (data/N5-kanji.js, N4-kanji.js) are practised inside words, without handwriting.
// Their cards have their own ids, so they are independent of the class kanji.
function registerJlptKanji(level, title, kanji) {
  const id = `${level}-kanji`; // differs from the vocab list's id: both can be (de)selected separately
  const list = kanji.map((k, i) => ({ ...k, id: `JK:${k.k}`, jp: k.k, lesson: id, label: level, order: i, kanji: true, jlpt: true }));
  KANJI_LESSONS.push({ id, label: level, title, group: "JLPT", words: list });
}

// Stroke paths per kanji (data/kanjivg.js), in stroke order, in a 109 × 109 box.
const STROKES = {};

function registerStrokes(strokes) {
  Object.assign(STROKES, strokes);
}
