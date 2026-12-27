import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

export const dynamic = 'force-dynamic';

let cachedData = null;
let cachedPeliculasMtime = 0;
let cachedEstrenosMtime = 0;

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededShuffle(arr, seedStr) {
  const out = arr.slice();
  let s = hashSeed(seedStr) || 1;
  const rand = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function normalizePoster(url) {
  if (!url) return '';
  return url.replace('https://media.themoviedb.org/', 'https://image.tmdb.org/');
}

function normTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]+/g, ' ')
    .trim();
}

function normalizeItem(raw, isEstrenoFlag, todayUtc, cutoffRecent) {
  const poster = normalizePoster(raw.poster);
  if (!poster) return null;

  const isAnime = raw.categoria === 'Anime' || raw.tipo === 'anime';
  const tipo = isAnime ? 'anime' : (raw.tipo === 'serie' ? 'serie' : 'pelicula');
  const seccion = isAnime ? 'anime' : (tipo === 'serie' ? 'series' : 'peliculas');
  const tmdbId = raw.tmdbId
    ? String(raw.tmdbId)
    : (String(raw.id || '').match(/(\d+)$/)?.[1] || '');

  const yearStr = String(raw['año'] || '2025');
  const releaseDate = String(raw.fechaEstreno || '');
  const hasRecentReleaseDate = Boolean(
    releaseDate && releaseDate >= cutoffRecent && releaseDate <= todayUtc
  );
  const esEstreno = Boolean(
    (isEstrenoFlag && (!releaseDate || releaseDate <= todayUtc)) ||
    hasRecentReleaseDate ||
    (raw.esEstreno === true && (!releaseDate || releaseDate <= todayUtc))
  );

  let btnTexto = 'Ver Película Completa';
  if (tipo === 'serie') btnTexto = 'Ver Serie Completa';
  else if (tipo === 'anime') btnTexto = 'Ver Anime Completo';

  return {
    id: String(raw.id),
    tmdbId,
    seccion,
    tipo,
    titulo: raw.titulo || raw.tituloOriginal || 'Sin título',
    descripcion: raw.descripcion || raw.sinopsis || `Ver ${raw.titulo || 'contenido'} en FilmTV.`,
    categoria: raw.categoria || (tipo === 'serie' ? 'Serie' : 'Película'),
    año: yearStr,
    valoracion: raw.valoracion || '7.5',
    poster,
    trailerKey: raw.trailerKey || raw.youtubeId || '',
    fechaEstreno: releaseDate,
    actualizadoEl: raw.actualizadoEl || '',
    esEstreno,
    urlDestino: `https://filtv.bytelog.lat/${tipo === 'pelicula' ? 'pelicula' : tipo}/${tmdbId || raw.id}`,
    btnTexto,
    likesCount: 0,
    savesCount: 0,
    sharesCount: 0
  };
}

function loadNormalizedCatalog() {
  const peliculasPath = path.join(process.cwd(), 'peliculas.json');
  const estrenosPath = path.join(process.cwd(), 'estrenos.json');

  const pStat = fs.existsSync(peliculasPath) ? fs.statSync(peliculasPath).mtimeMs : 0;
  const eStat = fs.existsSync(estrenosPath) ? fs.statSync(estrenosPath).mtimeMs : 0;
  const todayUtc = new Date().toISOString().slice(0, 10);
  const cutoffRecent = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);

  if (
    cachedData &&
    cachedData.todayUtc === todayUtc &&
    pStat === cachedPeliculasMtime &&
    eStat === cachedEstrenosMtime
  ) {
    return cachedData;
  }

  const seenIds = new Set();
  const titleIndexMap = new Map();
  const estrenosIds = new Set();
  const estrenosList = [];
  const fullList = [];

  const addOrUpgradeItem = (raw, isEstrenoFlag) => {
    if (!raw || !raw.id || seenIds.has(raw.id)) return;
    const norm = normalizeItem(raw, isEstrenoFlag, todayUtc, cutoffRecent);
    if (!norm) return;
    const tKey = normTitleKey(norm.titulo);
    if (titleIndexMap.has(tKey)) {
      const existingIdx = titleIndexMap.get(tKey);
      const existing = fullList[existingIdx];
      // Si la copia nueva SÍ tiene tráiler y la existente no, reemplazar para priorizar videos reproducibles
      if (!existing.trailerKey && norm.trailerKey) {
        fullList[existingIdx] = norm;
        seenIds.add(norm.id);
        if (isEstrenoFlag) {
          estrenosIds.add(norm.id);
          estrenosList.push(norm);
        }
      }
      return;
    }
    seenIds.add(norm.id);
    titleIndexMap.set(tKey, fullList.length);
    if (isEstrenoFlag) {
      estrenosIds.add(norm.id);
      estrenosList.push(norm);
    }
    fullList.push(norm);
  };

  if (eStat > 0) {
    try {
      const rawEstrenos = JSON.parse(fs.readFileSync(estrenosPath, 'utf-8'));
      for (const raw of rawEstrenos) addOrUpgradeItem(raw, true);
    } catch (err) {
      console.error('Error reading estrenos.json in reels-feed:', err);
    }
  }

  if (pStat > 0) {
    try {
      const rawPelis = JSON.parse(fs.readFileSync(peliculasPath, 'utf-8'));
      for (const raw of rawPelis) addOrUpgradeItem(raw, false);
    } catch (err) {
      console.error('Error reading peliculas.json in reels-feed:', err);
    }
  }

  cachedData = {
    todayUtc,
    estrenosList,
    fullList,
    estrenosIds,
    updatedAt: new Date(Math.max(pStat, eStat) || Date.now()).toISOString()
  };
  cachedPeliculasMtime = pStat;
  cachedEstrenosMtime = eStat;
  return cachedData;
}

function interleaveByType(items) {
  const movies = items.filter(x => x.tipo === 'pelicula');
  const series = items.filter(x => x.tipo === 'serie');
  const anime = items.filter(x => x.tipo === 'anime');
  const out = [];
  const maxLen = Math.max(movies.length, series.length, anime.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < movies.length) out.push(movies[i]);
    if (i < series.length) out.push(series[i]);
    if (i < anime.length) out.push(anime[i]);
  }
  return out;
}

function buildSectionSlice({ section, excludeSet, excludeTitlesSet, excludeTrailersSet, onlyWithTrailer, limit, daySeed }) {
  const { fullList, estrenosIds, updatedAt } = loadNormalizedCatalog();

  const matchesSection = (item) => {
    if (section === 'peliculas') return item.tipo === 'pelicula';
    if (section === 'series') return item.tipo === 'serie';
    if (section === 'anime') return item.tipo === 'anime';
    return true; // para_ti incluye películas, series y anime
  };

  const sectionItems = fullList.filter(matchesSection);
  const unseen = sectionItems.filter(it => {
    if (excludeSet.has(it.id)) return false;
    const tKey = normTitleKey(it.titulo);
    if (excludeTitlesSet && excludeTitlesSet.has(tKey)) return false;
    if (it.trailerKey && excludeTrailersSet && excludeTrailersSet.has(it.trailerKey)) return false;
    return true;
  });

  // Priorizar ESTRICTAMENTE los que SÍ tienen tráiler reproducible; dejar pósters sin tráiler al final
  const unseenPlayable = unseen.filter(it => Boolean(it.trailerKey && it.trailerKey.trim()));
  const unseenPosterOnly = unseen.filter(it => !(it.trailerKey && it.trailerKey.trim()));

  let recycled = false;
  let selected = [];
  const pickedTitles = new Set();
  const pickedTrailers = new Set();
  const tryPush = (item) => {
    if (selected.length >= limit) return;
    const tKey = normTitleKey(item.titulo);
    if (pickedTitles.has(tKey)) return;
    if (item.trailerKey && pickedTrailers.has(item.trailerKey)) return;
    pickedTitles.add(tKey);
    if (item.trailerKey) pickedTrailers.add(item.trailerKey);
    selected.push(item);
  };

  const pEstrenos = seededShuffle(unseenPlayable.filter(it => it.esEstreno || estrenosIds.has(it.id)), `${daySeed}:${section}:p_est`);
  const pMainRaw = seededShuffle(unseenPlayable.filter(it => !it.esEstreno && !estrenosIds.has(it.id)), `${daySeed}:${section}:p_main`);
  const pMain = section === 'para_ti' ? interleaveByType(pMainRaw) : pMainRaw;

  const pEstQuota = Math.min(pEstrenos.length, Math.max(8, Math.ceil(limit * 0.55)));
  for (let i = 0; i < pEstQuota; i++) tryPush(pEstrenos[i]);
  for (let i = 0; i < pMain.length; i++) tryPush(pMain[i]);
  for (let i = pEstQuota; i < pEstrenos.length; i++) tryPush(pEstrenos[i]);

  if (!onlyWithTrailer && selected.length < limit) {
    const noEstrenos = seededShuffle(unseenPosterOnly.filter(it => it.esEstreno || estrenosIds.has(it.id)), `${daySeed}:${section}:n_est`);
    const noMain = seededShuffle(unseenPosterOnly.filter(it => !it.esEstreno && !estrenosIds.has(it.id) && it.categoria !== 'Documentales'), `${daySeed}:${section}:n_main`);
    const noDocs = seededShuffle(unseenPosterOnly.filter(it => !it.esEstreno && !estrenosIds.has(it.id) && it.categoria === 'Documentales'), `${daySeed}:${section}:n_docs`);
    const noRest = section === 'para_ti' ? interleaveByType(noMain).concat(noDocs) : noMain.concat(noDocs);
    for (let i = 0; i < noEstrenos.length; i++) tryPush(noEstrenos[i]);
    for (let i = 0; i < noRest.length; i++) tryPush(noRest[i]);
  }

  const withTrailerRemaining = Math.max(0, unseenPlayable.length - selected.filter(x => Boolean(x.trailerKey)).length);
  return {
    items: selected,
    totalInSection: sectionItems.length,
    unseenRemaining: Math.max(0, unseen.length - selected.length),
    withTrailerRemaining,
    estrenosAvailable: pEstrenos.length,
    recycled,
    updatedAt
  };
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const section = searchParams.get('section') || 'para_ti';
    const limit = Math.min(60, Math.max(5, parseInt(searchParams.get('limit') || '25', 10)));
    const daySeed = searchParams.get('daySeed') || new Date().toISOString().slice(0, 10);
    const excludeParam = searchParams.get('exclude') || '';
    const onlyWithTrailer = searchParams.get('onlyWithTrailer') === 'true';
    const excludeSet = new Set(excludeParam ? excludeParam.split(',').filter(Boolean) : []);

    const result = buildSectionSlice({ section, excludeSet, onlyWithTrailer, limit, daySeed });
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' }
    });
  } catch (error) {
    console.error('Error in GET /api/reels-feed:', error);
    return NextResponse.json({ items: [], error: 'Failed to build feed' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const section = body.section || 'para_ti';
    const limit = Math.min(60, Math.max(5, parseInt(body.limit || '25', 10)));
    const daySeed = body.daySeed || new Date().toISOString().slice(0, 10);
    const onlyWithTrailer = Boolean(body.onlyWithTrailer);
    const excludeArr = Array.isArray(body.exclude) ? body.exclude : [];
    const excludeTitlesArr = Array.isArray(body.excludeTitles) ? body.excludeTitles : [];
    const excludeTrailersArr = Array.isArray(body.excludeTrailers) ? body.excludeTrailers : [];
    const excludeSet = new Set(excludeArr.map(String));
    const excludeTitlesSet = new Set(excludeTitlesArr.map(String));
    const excludeTrailersSet = new Set(excludeTrailersArr.map(String));

    const result = buildSectionSlice({ section, excludeSet, excludeTitlesSet, excludeTrailersSet, onlyWithTrailer, limit, daySeed });
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' }
    });
  } catch (error) {
    console.error('Error in POST /api/reels-feed:', error);
    return NextResponse.json({ items: [], error: 'Failed to build feed' }, { status: 500 });
  }
}
