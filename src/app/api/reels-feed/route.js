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
  const estrenosIds = new Set();
  const estrenosList = [];
  const fullList = [];

  if (eStat > 0) {
    try {
      const rawEstrenos = JSON.parse(fs.readFileSync(estrenosPath, 'utf-8'));
      for (const raw of rawEstrenos) {
        if (!raw || !raw.id || seenIds.has(raw.id)) continue;
        const norm = normalizeItem(raw, true, todayUtc, cutoffRecent);
        if (!norm) continue;
        seenIds.add(norm.id);
        estrenosIds.add(norm.id);
        estrenosList.push(norm);
        fullList.push(norm);
      }
    } catch (err) {
      console.error('Error reading estrenos.json in reels-feed:', err);
    }
  }

  if (pStat > 0) {
    try {
      const rawPelis = JSON.parse(fs.readFileSync(peliculasPath, 'utf-8'));
      for (const raw of rawPelis) {
        if (!raw || !raw.id || seenIds.has(raw.id)) continue;
        const norm = normalizeItem(raw, false, todayUtc, cutoffRecent);
        if (!norm) continue;
        seenIds.add(norm.id);
        fullList.push(norm);
      }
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

function buildSectionSlice({ section, excludeSet, limit, daySeed }) {
  const { fullList, estrenosIds, updatedAt } = loadNormalizedCatalog();

  const matchesSection = (item) => {
    if (section === 'peliculas') return item.tipo === 'pelicula';
    if (section === 'series') return item.tipo === 'serie';
    if (section === 'anime') return item.tipo === 'anime';
    return true; // para_ti incluye películas, series y anime
  };

  const sectionItems = fullList.filter(matchesSection);
  const unseen = sectionItems.filter(it => !excludeSet.has(it.id));
  let recycled = false;
  const pool = unseen.length > 0 ? unseen : (recycled = true, sectionItems);

  const unseenEstrenos = pool.filter(it => it.esEstreno || estrenosIds.has(it.id));
  const unseenMainstream = pool.filter(it => !it.esEstreno && !estrenosIds.has(it.id) && it.categoria !== 'Documentales');
  const unseenDocs = pool.filter(it => !it.esEstreno && !estrenosIds.has(it.id) && it.categoria === 'Documentales');

  // Rotación diaria estable usando daySeed (prioriza estrenos reales y catálogo general antes de documentales)
  const shuffledEstrenos = seededShuffle(unseenEstrenos, `${daySeed}:${section}:estrenos`);
  const shuffledMain = seededShuffle(unseenMainstream, `${daySeed}:${section}:main`);
  const shuffledDocs = seededShuffle(unseenDocs, `${daySeed}:${section}:docs`);

  // En Para ti, intercalar película/serie/anime para máxima variedad
  let combinedRest = [];
  if (section === 'para_ti') {
    const movies = shuffledMain.filter(x => x.tipo === 'pelicula');
    const series = shuffledMain.filter(x => x.tipo === 'serie');
    const anime = shuffledMain.filter(x => x.tipo === 'anime');
    const maxLen = Math.max(movies.length, series.length, anime.length);
    for (let i = 0; i < maxLen && combinedRest.length < limit * 2; i++) {
      if (i < movies.length) combinedRest.push(movies[i]);
      if (i < series.length) combinedRest.push(series[i]);
      if (i < anime.length) combinedRest.push(anime[i]);
    }
    if (combinedRest.length < limit) combinedRest = combinedRest.concat(shuffledDocs);
  } else {
    combinedRest = shuffledMain.concat(shuffledDocs);
  }

  // Priorizar estrenos reales no vistos al frente, seguidos de catálogo diverso
  const selected = [];
  const estrenoQuota = Math.min(shuffledEstrenos.length, Math.max(8, Math.ceil(limit * 0.4)));
  for (let i = 0; i < estrenoQuota && selected.length < limit; i++) {
    selected.push(shuffledEstrenos[i]);
  }
  for (let i = 0; i < combinedRest.length && selected.length < limit; i++) {
    selected.push(combinedRest[i]);
  }
  for (let i = estrenoQuota; i < shuffledEstrenos.length && selected.length < limit; i++) {
    selected.push(shuffledEstrenos[i]);
  }

  return {
    items: selected,
    totalInSection: sectionItems.length,
    unseenRemaining: Math.max(0, unseen.length - selected.length),
    estrenosAvailable: unseenEstrenos.length,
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
    const excludeSet = new Set(excludeParam ? excludeParam.split(',').filter(Boolean) : []);

    const result = buildSectionSlice({ section, excludeSet, limit, daySeed });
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
    const excludeArr = Array.isArray(body.exclude) ? body.exclude : [];
    const excludeSet = new Set(excludeArr.map(String));

    const result = buildSectionSlice({ section, excludeSet, limit, daySeed });
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' }
    });
  } catch (error) {
    console.error('Error in POST /api/reels-feed:', error);
    return NextResponse.json({ items: [], error: 'Failed to build feed' }, { status: 500 });
  }
}
