import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

export const dynamic = 'force-dynamic';

let cachedCatalog = null;
let cachedPeliculasMtime = 0;
let cachedEstrenosMtime = 0;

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
    btnTexto
  };
}

function getSortScoreDate(item) {
  if (item.fechaEstreno && /^\d{4}-\d{2}-\d{2}$/.test(item.fechaEstreno)) {
    return item.fechaEstreno;
  }
  const yr = String(item['año'] || '0000').slice(0, 4);
  return /^\d{4}$/.test(yr) ? `${yr}-01-01` : '0000-01-01';
}

function sortItems(items, sortKey) {
  const out = items.slice();
  if (sortKey === 'rating') {
    out.sort((a, b) => (parseFloat(b.valoracion) || 0) - (parseFloat(a.valoracion) || 0));
  } else if (sortKey === 'az') {
    out.sort((a, b) => a.titulo.localeCompare(b.titulo, 'es', { sensitivity: 'base' }));
  } else {
    // recent: estrenos first, then fecha/año desc, then rating desc
    out.sort((a, b) => {
      if (a.esEstreno !== b.esEstreno) return a.esEstreno ? -1 : 1;
      const da = getSortScoreDate(a);
      const db = getSortScoreDate(b);
      if (da !== db) return db.localeCompare(da);
      return (parseFloat(b.valoracion) || 0) - (parseFloat(a.valoracion) || 0);
    });
  }
  return out;
}

function loadCatalogData() {
  const peliculasPath = path.join(process.cwd(), 'peliculas.json');
  const estrenosPath = path.join(process.cwd(), 'estrenos.json');
  const pStat = fs.existsSync(peliculasPath) ? fs.statSync(peliculasPath).mtimeMs : 0;
  const eStat = fs.existsSync(estrenosPath) ? fs.statSync(estrenosPath).mtimeMs : 0;
  const todayUtc = new Date().toISOString().slice(0, 10);
  const cutoffRecent = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);

  if (
    cachedCatalog &&
    cachedCatalog.todayUtc === todayUtc &&
    pStat === cachedPeliculasMtime &&
    eStat === cachedEstrenosMtime
  ) {
    return cachedCatalog;
  }

  const seen = new Set();
  const fullList = [];
  const estrenosList = [];
  const catMap = new Map();
  let peliculaCount = 0;
  let serieCount = 0;
  let animeCount = 0;

  const pushItem = (norm, isEstreno) => {
    if (!norm || seen.has(norm.id)) return;
    seen.add(norm.id);
    fullList.push(norm);
    if (isEstreno || norm.esEstreno) estrenosList.push(norm);
    if (norm.tipo === 'pelicula') peliculaCount++;
    else if (norm.tipo === 'serie') serieCount++;
    else if (norm.tipo === 'anime') animeCount++;
    const cat = norm.categoria || 'Sin categoría';
    catMap.set(cat, (catMap.get(cat) || 0) + 1);
  };

  if (eStat > 0) {
    try {
      const rawEstrenos = JSON.parse(fs.readFileSync(estrenosPath, 'utf-8'));
      for (const raw of rawEstrenos) {
        pushItem(normalizeItem(raw, true, todayUtc, cutoffRecent), true);
      }
    } catch (err) {
      console.error('Error reading estrenos.json in catalog-browse:', err);
    }
  }

  if (pStat > 0) {
    try {
      const rawPelis = JSON.parse(fs.readFileSync(peliculasPath, 'utf-8'));
      for (const raw of rawPelis) {
        pushItem(normalizeItem(raw, false, todayUtc, cutoffRecent), false);
      }
    } catch (err) {
      console.error('Error reading peliculas.json in catalog-browse:', err);
    }
  }

  const categories = [...catMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'es'));

  const byCategory = new Map();
  for (const item of fullList) {
    const cat = item.categoria || 'Sin categoría';
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(item);
  }

  // Sort each category once by recent for fast overview shelves
  const shelves = [];
  if (estrenosList.length > 0) {
    shelves.push({
      key: 'estrenos',
      label: 'Estrenos y Novedades',
      tipo: 'estrenos',
      categoria: '',
      count: estrenosList.length,
      items: sortItems(estrenosList, 'recent').slice(0, 12)
    });
  }

  const preferredOrder = [
    'Acción',
    'Ciencia Ficción',
    'Terror',
    'Drama',
    'Comedia',
    'Anime',
    'Infantil',
    'Documentales'
  ];

  const orderedCategories = [
    ...preferredOrder.map(name => categories.find(c => c.name === name)).filter(Boolean),
    ...categories.filter(c => !preferredOrder.includes(c.name))
  ];

  for (const cat of orderedCategories) {
    const list = byCategory.get(cat.name) || [];
    if (!list.length) continue;
    shelves.push({
      key: `cat:${cat.name}`,
      label: cat.name,
      tipo: 'all',
      categoria: cat.name,
      count: cat.count,
      items: sortItems(list, 'recent').slice(0, 12)
    });
  }

  cachedCatalog = {
    todayUtc,
    total: fullList.length,
    types: [
      { key: 'all', label: 'Todo', count: fullList.length },
      { key: 'estrenos', label: 'Estrenos', count: estrenosList.length },
      { key: 'pelicula', label: 'Películas', count: peliculaCount },
      { key: 'serie', label: 'Series', count: serieCount },
      { key: 'anime', label: 'Anime', count: animeCount }
    ],
    categories,
    shelves,
    fullList
  };
  cachedPeliculasMtime = pStat;
  cachedEstrenosMtime = eStat;
  return cachedCatalog;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get('mode') || 'list';
    const data = loadCatalogData();

    if (mode === 'overview') {
      return NextResponse.json(
        {
          total: data.total,
          types: data.types,
          categories: data.categories,
          shelves: data.shelves
        },
        {
          headers: { 'Cache-Control': 'public, max-age=300, s-maxage=600, stale-while-revalidate=300' }
        }
      );
    }

    const tipo = searchParams.get('tipo') || 'all';
    const categoria = (searchParams.get('categoria') || '').trim();
    const q = (searchParams.get('q') || '').trim().toLowerCase();
    const sort = searchParams.get('sort') || 'recent';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(60, Math.max(12, parseInt(searchParams.get('limit') || '40', 10) || 40));

    let filtered = data.fullList.filter(item => {
      if (tipo === 'estrenos' && !item.esEstreno) return false;
      if ((tipo === 'pelicula' || tipo === 'serie' || tipo === 'anime') && item.tipo !== tipo) return false;
      if (categoria && item.categoria !== categoria) return false;
      if (q) {
        const hay = `${item.titulo} ${item.categoria} ${item.descripcion}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered = sortItems(filtered, sort);
    const total = filtered.length;
    const start = (page - 1) * limit;
    const items = filtered.slice(start, start + limit);

    return NextResponse.json(
      {
        items,
        total,
        page,
        limit,
        hasMore: start + items.length < total,
        types: data.types,
        categories: data.categories
      },
      {
        headers: { 'Cache-Control': 'public, max-age=120, s-maxage=300' }
      }
    );
  } catch (error) {
    console.error('Error in GET /api/catalog-browse:', error);
    return NextResponse.json({ items: [], error: 'Failed to load catalog' }, { status: 500 });
  }
}
