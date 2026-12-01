import { INSTRUMENT_PRESETS, keyName, targetFifths, tonicOfFifths, semitoneDistance, mod } from './theory.js';
import { transposeChordText, detectKey as detectChordKey } from './chords.js';
import { transposeMusicXml, detectKey as detectXmlKey } from './musicxml.js';
import { SAMPLE_MUSICXML, SAMPLE_CHORDS } from './sample.js';
import { isChordLine } from './chords.js';
import { buildSystemPrompt, buildFixPrompt, buildVerifyPrompt, buildMelodyPrompt, applyMelody, buildGroupingPrompt, parseLayout, parsePageRange, extractJson, validateSystem, mergeSystems, buildMusicXml, contextFrom } from './omr.js';
import { openPdf, extractText, renderPage, imageToCanvas, grayOf, cropToBlob, cropRect, melodyCrop, labeledPage, canvasToBlob } from './pdf.js';
import { detectStaves, systemBands, guessGroups, splitX } from './layout.js';

const $ = (id) => document.getElementById(id);
const el = {
  fromKey: $('fromKey'), toKey: $('toKey'), direction: $('direction'), semis: $('semis'),
  preset: $('preset'), prefer: $('prefer'), summary: $('summary'),
  file: $('file'), drop: $('drop'), xmlActions: $('xmlActions'), fileName: $('fileName'),
  xmlError: $('xmlError'), score: $('score'), viewResult: $('viewResult'), viewOriginal: $('viewOriginal'),
  chordIn: $('chordIn'), chordOut: $('chordOut'),
};

const state = {
  tab: 'xml',
  xml: { original: null, transposed: null, name: '', key: { fifths: 0, minor: false }, view: 'result' },
  chordKey: { fifths: 0, minor: false }, // 자동 감지 결과
};

const INTERVALS = ['완전1도(같은 음)', '단2도', '장2도', '단3도', '장3도', '완전4도', '증4도/감5도', '완전5도', '단6도', '장6도', '단7도', '장7도', '옥타브'];
const PITCH_ORDER = (f) => mod(7 * f, 12); // 조표 → 으뜸음 피치클래스

// ---------- 설정 UI ----------

INSTRUMENT_PRESETS.forEach((p) => el.preset.add(new Option(p.label, p.id)));

function currentFromKey() {
  if (state.tab === 'xml') return state.xml.key;
  const v = el.fromKey.value;
  if (v === 'auto') return state.chordKey;
  const [f, m] = v.split(':');
  return { fifths: +f, minor: m === 'm' };
}

function keysFor(minor) {
  const list = [];
  for (let f = -7; f <= 7; f++) list.push(f);
  return list.sort((a, b) => PITCH_ORDER(minor ? a + 3 : a) - PITCH_ORDER(minor ? b + 3 : b) || a - b)
    .map((f) => ({ f, name: keyName(f, minor, 'unicode') }));
}

function fillFromKeySelect() {
  const sel = el.fromKey;
  const prev = sel.value;
  sel.innerHTML = '';
  if (state.tab === 'xml') {
    const k = state.xml.key;
    sel.add(new Option(`${keyName(k.fifths, k.minor, 'unicode')}${k.minor ? ' (단조)' : ' (장조)'} — 악보 조표`, 'xml'));
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  const k = state.chordKey;
  sel.add(new Option(`자동 감지 (${keyName(k.fifths, k.minor, 'unicode')})`, 'auto'));
  for (const minor of [false, true]) {
    for (const { f, name } of keysFor(minor)) sel.add(new Option(name, `${f}:${minor ? 'm' : ''}`));
  }
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : 'auto';
}

function fillToKeySelect() {
  const from = currentFromKey();
  const sel = el.toKey;
  sel.innerHTML = '';
  for (const { f, name } of keysFor(from.minor)) sel.add(new Option(name, f));
  sel.value = targetFifths(from.fifths, +el.semis.value || 0, el.prefer.value);
}

function semisForTarget(from, toFifths) {
  const offset = from.minor ? 3 : 0;
  const a = tonicOfFifths(from.fifths + offset);
  const b = tonicOfFifths(toFifths + offset);
  const up = semitoneDistance(a, b);
  const dir = el.direction.value;
  if (dir === 'up') return up;
  if (dir === 'down') return up === 0 ? 0 : up - 12;
  return up > 6 ? up - 12 : up;
}

function interval(semis) {
  if (semis === 0) return '이동 없음';
  const abs = Math.abs(semis);
  const oct = Math.floor(abs / 12);
  const rest = abs % 12;
  const name = rest === 0 ? `${oct === 1 ? '' : oct}옥타브` : (oct ? `${oct}옥타브 + ` : '') + INTERVALS[rest];
  return `${name} ${semis > 0 ? '위' : '아래'}`;
}

function updateSummary(fromName, toName) {
  const s = +el.semis.value || 0;
  el.summary.textContent = `${fromName} → ${toName}  ·  반음 ${s > 0 ? '+' : ''}${s} (${interval(s)})`;
}

// ---------- MusicXML ----------

let osmd = null;
let renderTimer = null;

function getOsmd() {
  if (!osmd) {
    if (!window.opensheetmusicdisplay) throw new Error('악보 렌더러를 불러오지 못했습니다 (인터넷 연결 확인). 다운로드는 정상 동작합니다.');
    osmd = new window.opensheetmusicdisplay.OpenSheetMusicDisplay(el.score, {
      backend: 'svg', autoResize: true, drawTitle: true, drawingParameters: 'default',
    });
  }
  return osmd;
}

function showError(msg) {
  el.xmlError.textContent = msg || '';
  el.xmlError.hidden = !msg;
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(async () => {
    const xml = state.xml.view === 'result' ? state.xml.transposed : state.xml.original;
    if (!xml) return;
    try {
      const o = getOsmd();
      await o.load(xml);
      o.render();
    } catch (e) {
      showError(e.message || String(e));
    }
  }, 150);
}

function transposeXml() {
  if (!state.xml.original) return;
  try {
    const doc = new DOMParser().parseFromString(state.xml.original, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('XML을 읽을 수 없습니다. 파일이 손상되지 않았는지 확인해 주세요.');
    const info = transposeMusicXml(doc, +el.semis.value || 0, { prefer: el.prefer.value });
    state.xml.transposed = new XMLSerializer().serializeToString(doc);
    state.xml.info = info;
    showError(info.quarterToneSkipped ? `미분음 ${info.quarterToneSkipped}개는 이조하지 않았습니다.` : '');
    const k = state.xml.key;
    updateSummary(keyName(k.fifths, k.minor, 'unicode'), keyName(targetFifths(k.fifths, +el.semis.value || 0, el.prefer.value), k.minor, 'unicode'));
    scheduleRender();
  } catch (e) {
    showError(e.message || String(e));
  }
}

async function readScoreFile(file) {
  if (/\.mxl$/i.test(file.name)) {
    if (!window.JSZip) throw new Error('.mxl 압축 해제 라이브러리를 불러오지 못했습니다. .musicxml 파일을 사용해 주세요.');
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    let path = null;
    const container = zip.file('META-INF/container.xml');
    if (container) {
      const c = new DOMParser().parseFromString(await container.async('string'), 'application/xml');
      path = c.getElementsByTagName('rootfile')[0]?.getAttribute('full-path');
    }
    path ||= Object.keys(zip.files).find((p) => !p.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(p));
    if (!path || !zip.file(path)) throw new Error('.mxl 안에서 악보 파일을 찾을 수 없습니다.');
    return zip.file(path).async('string');
  }
  return file.text();
}

function loadXml(xmlString, name) {
  $('omrNote').hidden = true;
  const doc = new DOMParser().parseFromString(xmlString, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    showError('XML을 읽을 수 없습니다. MusicXML 파일이 맞는지 확인해 주세요.');
    return;
  }
  state.xml.original = xmlString;
  state.xml.name = name;
  state.xml.key = detectXmlKey(doc);
  el.fileName.textContent = name;
  el.xmlActions.hidden = false;
  el.score.hidden = false;
  setView('result');
  fillFromKeySelect();
  fillToKeySelect();
  transposeXml();
}

async function handleFile(file) {
  if (!file) return;
  showError('');
  try {
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') return await handlePdf(file);
    if (/^image\//.test(file.type)) return await recognizePages([await imageToCanvas(file)], file.name);
    loadXml(await readScoreFile(file), file.name);
  } catch (e) {
    showError(e.message || String(e));
  }
}

// ---------- PDF / 사진 악보 ----------

const MAX_PAGES = 12;
let omrAbort = null;

function setStatus(msg) {
  $('omrStatus').hidden = !msg;
  $('omrText').textContent = msg || '';
}

async function handlePdf(file) {
  setStatus('PDF를 읽는 중…');
  try {
    const pdf = await openPdf(await file.arrayBuffer());
    const text = await extractText(pdf);
    const lines = text.split('\n');
    const chordLines = lines.filter((l) => isChordLine(l)).length;
    const bracketChords = (text.match(/\[[A-G][^\]\s]*\]/g) || []).length;
    if (chordLines >= 2 || bracketChords >= 3) {
      // 글자로 된 코드 악보 → 코드 악보 탭으로
      setStatus('');
      document.querySelector('.tabs [data-tab="chord"]').click();
      el.chordIn.value = text;
      el.fromKey.value = 'auto';
      transposeChords();
      fillToKeySelect();
      $('chordNote').textContent = `"${file.name}"에서 코드 ${chordLines}줄을 읽어 왔습니다. 줄 맞춤이 어긋난 곳은 직접 고쳐 주세요.`;
      return;
    }
    const chosen = parsePageRange($('pageRange').value, pdf.numPages);
    if ($('pageRange').value.trim() && !chosen) throw new Error('읽을 페이지를 "2-5"나 "2, 3, 5"처럼 적어 주세요.');
    let pageNos = chosen || Array.from({ length: pdf.numPages }, (_, i) => i + 1);
    const note = pageNos.length > MAX_PAGES ? `앞 ${MAX_PAGES}페이지만 인식했습니다.` : '';
    pageNos = pageNos.slice(0, MAX_PAGES);
    const pages = [];
    for (let i = 0; i < pageNos.length; i++) {
      setStatus(`페이지 이미지 준비 중… (${i + 1}/${pageNos.length})`);
      pages.push(await renderPage(pdf, pageNos[i]));
    }
    await recognizePages(pages, file.name, note, { pageNos, userChosen: !!chosen });
  } finally {
    if (!omrAbort) setStatus('');
  }
}

const SAMPLE_ERRORS = {
  no_score: '본문 악보 페이지를 찾지 못했습니다. "읽을 페이지"에 악보가 있는 쪽을 직접 적어 주세요.',
  cancelled: '악보 인식을 멈췄습니다.',
  not_granted: 'Claude 사용을 허용하지 않아 악보를 인식할 수 없습니다.',
  rate_limited: '요청이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.',
  image_rejected: '이미지를 보낼 수 없습니다 (형식이나 크기 문제).',
};
const sampleMessage = (e) => SAMPLE_ERRORS[e?.code] || `악보 인식 중 오류가 났습니다 (${e?.code || e?.message || e}).`;

/** 페이지 하나를 단(system) 이미지들로 자른다. */
async function splitPage(sample, canvas, pageNo, pageCount, maxParts, { multi, userChosen }) {
  const gray = grayOf(canvas);
  const W = canvas.width;
  const H = canvas.height;
  const { staves, skew, xRef } = detectStaves(gray, W, H);
  if (staves.length === 0) {
    // 여러 페이지 중 오선이 없는 페이지(표지·해설 등)는 건너뛴다. 사진 한 장이면 통째로 보낸다.
    if (multi && !userChosen) return { skipped: true };
    return [{ blobs: [await cropToBlob(canvas, 0, H, 2400)], page: pageNo }];
  }
  let groups = null;
  if (staves.length > 1 || multi) {
    setStatus(`${pageNo} 페이지: 본문 악보인지 확인하고 단 나누는 중… (${pageCount}쪽 중)`);
    try {
      const { text } = await sample(buildGroupingPrompt(staves.length), {
        images: [await labeledPage(canvas, staves)],
        modelTier: 'default',
        signal: omrAbort.signal,
      });
      const layout = parseLayout(text, staves.length);
      // 직접 고른 페이지는 판단과 상관없이 읽는다
      if (!layout.main && !userChosen) return { skipped: true };
      groups = layout.groups;
    } catch (e) {
      if (e?.code === 'cancelled' || e?.code === 'not_granted') throw e;
    }
  }
  if (!groups) groups = staves.length > 1 ? guessGroups(gray, W, H, staves, skew, xRef) : [[0]];
  const bands = systemBands(staves, groups, W, H, skew);
  const out = [];
  for (let k = 0; k < bands.length; k++) {
    const b = bands[k];
    // 단을 마디선에서 좌우로 나눠 각각 원래 해상도에 가깝게 보낸다 (Claude는 큰 이미지를 줄여서 본다)
    const x = maxParts >= 2 ? splitX(gray, W, H, staves, groups[k], skew, xRef) : null;
    const blobs = x
      ? [await cropRect(canvas, 0, x + 4, b.y0, b.y1), await cropRect(canvas, x - 4, W, b.y0, b.y1)]
      : [await cropRect(canvas, 0, W, b.y0, b.y1, 2400, 2400 * 900)];
    // 맨 위 오선만 크게 자를 위치 (성악 선율 재확인용; 음자리표를 알게 된 뒤에 그린다)
    const g = groups[k];
    const top = staves[g[0]];
    const next = g.length > 1 ? staves[g[1]] : null;
    const shift = Math.abs(W * skew) / 2;
    const melody = g.length > 1 ? {
      canvas, staff: top, skew, xRef, x,
      y0: Math.max(0, Math.round(Math.max(b.y0, top.top - top.spacing * 4.5) - shift)),
      y1: Math.min(H, Math.round(Math.min(next.top - top.spacing * 0.8, top.bottom + top.spacing * 8) + shift)),
      W,
    } : null;
    out.push({ blobs, page: pageNo, melody });
  }
  return out;
}

/** 받아 적은 단(JSON)을 악보 그림(PNG)으로 다시 그린다 — 원본과 나란히 비교하기 위해 */
async function renderSystemPng(json) {
  if (!window.opensheetmusicdisplay) return null;
  const xml = buildMusicXml(mergeSystems([{ ...json, title: '' }]));
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:1800px;background:#fff';
  document.body.appendChild(host);
  try {
    const o = new window.opensheetmusicdisplay.OpenSheetMusicDisplay(host, {
      backend: 'svg', autoResize: false, drawTitle: false, drawPartNames: true, drawMeasureNumbers: true,
    });
    await o.load(xml);
    o.render();
    const svgs = [...host.querySelectorAll('svg')];
    if (!svgs.length) return null;
    const imgs = await Promise.all(svgs.map((svg) => new Promise((res, rej) => {
      const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = rej;
      img.src = url;
    })));
    const w = Math.max(...imgs.map((i) => i.width));
    const h = imgs.reduce((a, i) => a + i.height, 0);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    let y = 0;
    for (const i of imgs) { ctx.drawImage(i, 0, y); y += i.height; }
    return await new Promise((res) => c.toBlob(res, 'image/png'));
  } catch {
    return null;
  } finally {
    host.remove();
  }
}

/** 단 하나를 받아 적고 → 박자 검사·검토 → (정밀 모드) 다시 그려서 원본과 대조·교정 */
const normalizeStaves = (json) => (Array.isArray(json?.staves) ? json.staves : (json?.parts || []).map((p) => ({ part: p.name, clef: p.clef })));

async function transcribeSystem(sample, task, index, total, context, onProgress, { verify, melodyCheck, readTier, verifyTier }) {
  const parts = task.blobs.length;
  const ask = (prompt, images = task.blobs, tier = readTier) => sample(prompt, {
    images,
    modelTier: tier,
    signal: omrAbort.signal,
    onText: ({ text }) => onProgress(text.length),
  });
  let json = extractJson((await ask(buildSystemPrompt({ index, total, context, parts }))).text);
  const opts = { allowPickup: index === 1 };
  let problems = validateSystem(json, opts);
  if (problems.length) {
    onProgress(0, 'fix');
    try {
      const fixed = extractJson((await ask(buildFixPrompt(json, problems.slice(0, 20), parts))).text);
      const after = validateSystem(fixed, opts);
      if (after.length <= problems.length) { json = fixed; problems = after; }
    } catch (e) {
      if (e?.code === 'cancelled') throw e;
    }
  }
  let changes = [];
  if (verify) {
    onProgress(0, 'verify');
    try {
      const rendered = await renderSystemPng(json);
      if (rendered) {
        const obj = extractJson((await ask(buildVerifyPrompt(json, parts), [...task.blobs, rendered], verifyTier)).text);
        const fixed = obj.system && obj.system.measures ? obj.system : null;
        if (fixed) {
          const after = validateSystem(fixed, opts);
          // 교정 결과가 박자 검사에서 더 나빠지지 않을 때만 받아들인다
          if (after.length <= problems.length && fixed.measures.length === json.measures.length) {
            json = fixed;
            problems = after;
            changes = Array.isArray(obj.changes) ? obj.changes : [];
          }
        }
      }
    } catch (e) {
      if (e?.code === 'cancelled') throw e;
    }
  }
  // 성악 선율 재확인: 맨 위 오선만 크게, 음이름 눈금을 붙여 다시 읽는다
  const st = normalizeStaves(json);
  if (melodyCheck && task.melody && st.length > 1 && st[0].part !== st[1].part) {
    onProgress(0, 'melody');
    try {
      const m = task.melody;
      const clef = st[0].clef || 'G';
      const imgs = m.x
        ? [await melodyCrop(m.canvas, 0, m.x + 4, m.y0, m.y1, m.staff, m.skew, m.xRef, clef),
          await melodyCrop(m.canvas, m.x - 4, m.W, m.y0, m.y1, m.staff, m.skew, m.xRef, clef)]
        : [await melodyCrop(m.canvas, 0, m.W, m.y0, m.y1, m.staff, m.skew, m.xRef, clef)];
      const obj = extractJson((await ask(buildMelodyPrompt(json, imgs.length), imgs, verifyTier)).text);
      const r = applyMelody(json, obj);
      if (r.applied) {
        json = r.json;
        changes = changes.concat(Array.isArray(obj.changes) ? obj.changes.map((c) => `선율: ${c}`) : []);
      }
    } catch (e) {
      if (e?.code === 'cancelled') throw e;
    }
  }
  return { json, problems, changes };
}

async function recognizePages(canvases, name, note = '', { pageNos = canvases.map((_, i) => i + 1), userChosen = false } = {}) {
  const sample = window.claude?.use ? await window.claude.use('sample') : null;
  if (!sample) {
    throw new Error('오선 악보 인식은 claude.ai에서 이 페이지를 열었을 때만 쓸 수 있습니다. 글자로 된 코드 악보 PDF는 어디서나 됩니다.');
  }
  const limits = await sample.limits().catch(() => null);
  if (!limits?.images) throw new Error('이 화면에서는 악보 이미지를 Claude에게 보낼 수 없습니다.');

  showPages(await Promise.all(canvases.map((c) => canvasToBlob(c))));
  const maxImages = limits.images.maxCount ?? 1;
  // 정밀 인식은 (원본 조각들 + 다시 그린 그림)을 한 번에 보낸다
  const mode = document.querySelector('input[name="omrMode"]:checked')?.value || 'precise';
  const tiers = limits.modelTiers || ['default', 'complex', 'quick'];
  const pick = (want) => (tiers.includes(want) ? want : tiers.includes('default') ? 'default' : tiers[0]);
  const plan = {
    verify: mode !== 'min' && maxImages >= 2,
    melodyCheck: mode === 'precise',
    readTier: pick(mode === 'precise' ? 'complex' : 'default'),
    verifyTier: pick('complex'),
  };
  const precise = plan.verify;
  const maxParts = precise ? (maxImages >= 3 ? 2 : 1) : Math.min(2, maxImages);
  omrAbort = new AbortController();
  const notes = note ? [note] : [];
  let results = [];
  try {
    // 1) 페이지 → 단 이미지
    const tasks = [];
    const skipped = [];
    for (let i = 0; i < canvases.length; i++) {
      setStatus(`${pageNos[i]} 페이지: 오선 찾는 중…`);
      const r = await splitPage(sample, canvases[i], pageNos[i], canvases.length, maxParts, { multi: canvases.length > 1, userChosen });
      if (r.skipped) skipped.push(pageNos[i]);
      else tasks.push(...r);
    }
    if (skipped.length) notes.push(`표지·광고 등 본문 악보가 아닌 것으로 보여 ${skipped.join(', ')}쪽은 건너뛰었습니다. 필요하면 "읽을 페이지"에 직접 적어 주세요.`);
    if (!tasks.length) throw { code: 'no_score' };

    // 2) 단마다 받아 적기 (첫 단으로 파트 구성을 정한 뒤 나머지는 2개씩 동시에)
    results = new Array(tasks.length);
    const status = new Array(tasks.length).fill('');
    const show = () => {
      const done = results.filter(Boolean).length;
      const active = status.map((s, i) => (s ? `${i + 1}번 ${s}` : '')).filter(Boolean).join(', ');
      setStatus(`악보 읽는 중: ${done}/${tasks.length}단 완료${active ? ` (${active})` : ''} — 단마다 ${mode === 'precise' ? '3~5' : precise ? '2~4' : '1~2'}분 걸려요.`);
    };
    let context = '';
    const run = async (i) => {
      status[i] = '읽는 중';
      show();
      let stageLabel = '받아 적기';
      const r = await transcribeSystem(sample, tasks[i], i + 1, tasks.length, context, (chars, stage) => {
        if (stage) stageLabel = { fix: '박자 검토', verify: '원본과 대조', melody: '선율 재확인' }[stage];
        status[i] = chars ? `${stageLabel} ${Math.round(chars / 100) / 10}k자` : stageLabel;
        show();
      }, plan);
      status[i] = '';
      results[i] = r;
      show();
      return r;
    };
    const firstResult = await run(0);
    context = contextFrom(firstResult.json);
    let next = 1;
    const worker = async () => {
      while (next < tasks.length) {
        const i = next++;
        try {
          await run(i);
        } catch (e) {
          if (e?.code === 'cancelled' || e?.code === 'not_granted') throw e;
          status[i] = '';
          results[i] = { failed: true, error: e };
        }
      }
    };
    await Promise.all([worker(), worker()]);
  } catch (e) {
    const done = (results || []).filter((r) => r && !r.failed);
    if (!done.length) { omrAbort = null; setStatus(''); throw new Error(sampleMessage(e)); }
    notes.push(`${sampleMessage(e)} 읽은 부분까지만 보여 드립니다.`);
  }
  omrAbort = null;
  setStatus('');

  const ok = [];
  const failed = [];
  const unsure = [];
  (results || []).forEach((r, i) => {
    if (!r) return;
    if (r.failed) { failed.push(i + 1); return; }
    ok.push(r.json);
    if (r.problems.length) unsure.push(i + 1);
  });
  if (failed.length) notes.push(`${failed.join(', ')}번째 단은 읽지 못해 빠졌습니다.`);
  if (unsure.length) notes.push(`${unsure.join(', ')}번째 단은 박자가 맞지 않는 마디가 있어요. 특히 확인해 주세요.`);

  const corrected = (results || []).reduce((a, r) => a + (r && !r.failed ? r.changes.length : 0), 0);
  const modeName = { precise: '정밀', save: '절약', min: '최소' }[mode];
  notes.push(precise ? `${modeName} 모드: 원본과 대조해서 ${corrected}곳을 고쳤습니다.` : `${modeName} 모드로 읽었습니다.`);
  const base = name.replace(/(\.(pdf|png|jpe?g|webp|heic|gif|tiff?|bmp))+$/i, '');
  const merged = mergeSystems(ok);
  if (!merged.title) merged.title = base;
  const xml = buildMusicXml(merged);
  loadXml(xml, base + '.musicxml');
  $('omrNote').hidden = false;
  $('omrNote').textContent = `자동 인식 결과입니다. 틀린 음이 있을 수 있으니 아래 원본 페이지와 비교해 주세요. ${notes.join(' ')}`.trim();
}

function showPages(blobs) {
  const box = $('pages');
  box.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  box.innerHTML = '';
  for (const b of blobs) {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(b);
    img.alt = '원본 악보 페이지';
    box.appendChild(img);
  }
  $('pagesBox').hidden = false;
}

function setView(v) {
  state.xml.view = v;
  el.viewResult.setAttribute('aria-pressed', v === 'result');
  el.viewOriginal.setAttribute('aria-pressed', v === 'original');
  scheduleRender();
}

async function download() {
  if (!state.xml.transposed) return;
  const base = state.xml.name.replace(/\.(musicxml|xml|mxl)$/i, '');
  const to = keyName(targetFifths(state.xml.key.fifths, +el.semis.value || 0, el.prefer.value), state.xml.key.minor);
  const filename = `${base}_${to}.musicxml`;

  // claude.ai 아티팩트 안에서는 직접 다운로드가 막혀 있으므로 downloads 기능으로 zip을 저장한다.
  const downloads = window.claude?.use ? await window.claude.use('downloads') : null;
  if (downloads) {
    try {
      const zip = new window.JSZip();
      zip.file(filename, state.xml.transposed);
      const data = await zip.generateAsync({ type: 'blob' });
      await downloads.save({ filename: `${base}_${to}.zip`, data });
    } catch (e) {
      if (e?.code !== 'declined') showError(`저장하지 못했습니다: ${e?.message || e}`);
    }
    return;
  }

  const blob = new Blob([state.xml.transposed], { type: 'application/vnd.recordare.musicxml+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- 코드 악보 ----------

function transposeChords() {
  const text = el.chordIn.value;
  const detected = detectChordKey(text);
  if (detected) state.chordKey = detected;
  const autoOpt = el.fromKey.querySelector('option[value="auto"]');
  if (autoOpt) autoOpt.textContent = `자동 감지 (${keyName(state.chordKey.fifths, state.chordKey.minor, 'unicode')})`;
  if (el.fromKey.value === 'auto') fillToKeySelect();
  const from = currentFromKey();
  const r = transposeChordText(text, +el.semis.value || 0, { fromKey: from, prefer: el.prefer.value });
  el.chordOut.value = r.text;
  updateSummary(keyName(from.fifths, from.minor, 'unicode'), keyName(targetFifths(from.fifths, +el.semis.value || 0, el.prefer.value), from.minor, 'unicode'));
}

// ---------- 공통 ----------

function refresh() {
  if (state.tab === 'xml') {
    if (state.xml.original) transposeXml();
    else updateSummary(keyName(0, false, 'unicode'), keyName(targetFifths(0, +el.semis.value || 0, el.prefer.value), false, 'unicode'));
  } else {
    transposeChords();
  }
}

function setSemis(v, { keepPreset = false } = {}) {
  el.semis.value = Math.max(-36, Math.min(36, v));
  if (!keepPreset) el.preset.value = 'none';
  fillToKeySelect();
  refresh();
}

el.semis.addEventListener('input', () => setSemis(+el.semis.value || 0));
$('semiUp').addEventListener('click', () => setSemis((+el.semis.value || 0) + 1));
$('semiDown').addEventListener('click', () => setSemis((+el.semis.value || 0) - 1));
el.preset.addEventListener('change', () => {
  const p = INSTRUMENT_PRESETS.find((x) => x.id === el.preset.value);
  if (p && p.semitones !== null) setSemis(p.semitones, { keepPreset: true });
});
el.prefer.addEventListener('change', () => { fillToKeySelect(); refresh(); });
el.toKey.addEventListener('change', () => {
  const to = +el.toKey.value;
  el.prefer.value = to > 0 ? 'sharp' : to < 0 ? 'flat' : 'auto';
  el.preset.value = 'none';
  el.semis.value = semisForTarget(currentFromKey(), to);
  refresh();
});
el.direction.addEventListener('change', () => el.toKey.dispatchEvent(new Event('change')));
el.fromKey.addEventListener('change', () => {
  const to = +el.toKey.value;
  fillToKeySelect();
  // 단/장조가 같으면 목표 조를 유지하도록 반음 수를 다시 계산
  if ([...el.toKey.options].some((o) => +o.value === to)) {
    el.toKey.value = to;
    el.semis.value = semisForTarget(currentFromKey(), to);
  }
  refresh();
});

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  state.tab = b.dataset.tab;
  document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', x === b));
  $('tab-xml').hidden = state.tab !== 'xml';
  $('tab-chord').hidden = state.tab !== 'chord';
  fillFromKeySelect();
  fillToKeySelect();
  refresh();
}));

el.file.addEventListener('change', () => handleFile(el.file.files[0]));
['dragenter', 'dragover'].forEach((t) => el.drop.addEventListener(t, (e) => { e.preventDefault(); el.drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => el.drop.addEventListener(t, () => el.drop.classList.remove('over')));
el.drop.addEventListener('drop', (e) => { e.preventDefault(); handleFile(e.dataTransfer.files[0]); });
try {
  const saved = localStorage.getItem('ijo-omr-mode');
  const el0 = saved && document.querySelector(`input[name="omrMode"][value="${saved}"]`);
  if (el0) el0.checked = true;
} catch { /* 저장소를 못 쓰면 기본값 */ }
document.querySelectorAll('input[name="omrMode"]').forEach((r) => r.addEventListener('change', () => {
  try { localStorage.setItem('ijo-omr-mode', r.value); } catch { /* 무시 */ }
}));
$('loadSample').addEventListener('click', () => { $('pagesBox').hidden = true; loadXml(SAMPLE_MUSICXML, '예제 멜로디.musicxml'); });
$('omrStop').addEventListener('click', () => omrAbort?.abort());
el.viewResult.addEventListener('click', () => setView('result'));
el.viewOriginal.addEventListener('click', () => setView('original'));
$('download').addEventListener('click', download);
$('print').addEventListener('click', () => window.print());
if (window.claude?.use) {
  $('print').hidden = true; // 아티팩트 화면에서는 인쇄 창을 열 수 없음
  $('download').textContent = 'MusicXML 다운로드 (.zip)';
}

el.chordIn.addEventListener('input', () => { $('chordNote').textContent = ''; transposeChords(); });
$('chordSample').addEventListener('click', () => { el.chordIn.value = SAMPLE_CHORDS; el.fromKey.value = 'auto'; transposeChords(); fillToKeySelect(); });
$('chordCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(el.chordOut.value); $('chordCopy').textContent = '복사됨!'; } catch { el.chordOut.select(); }
  setTimeout(() => { $('chordCopy').textContent = '복사'; }, 1200);
});

fillFromKeySelect();
fillToKeySelect();
refresh();
