import requests
import json
import os
import time
from datetime import datetime, timedelta, timezone

TMDB_API_KEY = "04c35731a5ee918f014970082a0088b1"
BASE_URL = "https://api.themoviedb.org/3"

GENRE_MAP = {
    28: "Acción",
    12: "Aventura",
    16: "Animación",
    35: "Comedia",
    80: "Crimen",
    99: "Documentales",
    18: "Drama",
    10751: "Infantil",
    14: "Fantasía",
    36: "Historia",
    27: "Terror",
    10402: "Música",
    9648: "Misterio",
    10749: "Romance",
    878: "Ciencia Ficción",
    10770: "Película de TV",
    53: "Suspense",
    10752: "Bélica",
    37: "Western",
    10759: "Acción",
    10762: "Infantil",
    10765: "Ciencia Ficción",
    10768: "Bélica"
}

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
}


def get_genre_name(genre_ids, origin_countries=None):
    if genre_ids and 16 in genre_ids and origin_countries and "JP" in origin_countries:
        return "Anime"
    if not genre_ids:
        return "Acción"
    for gid in genre_ids:
        if gid in GENRE_MAP:
            return GENRE_MAP[gid]
    return "Acción"


def fetch_json(url, params):
    try:
        res = requests.get(url, params=params, headers=HEADERS, timeout=15)
        if res.status_code == 200:
            return res.json()
    except Exception as e:
        print(f"Error fetching {url}: {e}")
    return None


def fetch_trailer_key(media_type, tmdb_id):
    for lang in ("es-MX", "en-US", None):
        params = {"api_key": TMDB_API_KEY}
        if lang:
            params["language"] = lang
        data = fetch_json(f"{BASE_URL}/{media_type}/{tmdb_id}/videos", params)
        if data and data.get("results"):
            yt = [
                v for v in data["results"]
                if v.get("site") == "YouTube" and v.get("type") in ("Trailer", "Teaser") and v.get("key")
            ]
            if yt:
                official = next((v for v in yt if v.get("official")), yt[0])
                return official.get("key", "")
    return ""


def scrape_estrenos():
    now_utc = datetime.now(timezone.utc)
    today_str = now_utc.strftime("%Y-%m-%d")
    current_year = now_utc.year
    prev_year = current_year - 1
    cutoff_estreno = (now_utc - timedelta(days=120)).strftime("%Y-%m-%d")
    valid_years = {str(current_year), str(prev_year)}

    print(f"[{today_str}] Iniciando agente diario de estrenos y catálogo TMDB ({prev_year}-{current_year})...")

    raw_items = []
    seen_ids = set()

    movie_endpoints = [
        (f"{BASE_URL}/movie/now_playing", {"page": 1, "language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/movie/now_playing", {"page": 2, "language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/movie/now_playing", {"page": 3, "language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/trending/movie/day", {"language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/trending/movie/week", {"language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/discover/movie", {
            "api_key": TMDB_API_KEY,
            "language": "es-MX",
            "sort_by": "primary_release_date.desc",
            "primary_release_date.lte": today_str,
            "vote_count.gte": 15,
            "page": 1
        }),
        (f"{BASE_URL}/discover/movie", {
            "api_key": TMDB_API_KEY,
            "language": "es-MX",
            "sort_by": "popularity.desc",
            "primary_release_year": current_year,
            "primary_release_date.lte": today_str,
            "page": 1
        }),
        (f"{BASE_URL}/discover/movie", {
            "api_key": TMDB_API_KEY,
            "language": "es-MX",
            "sort_by": "popularity.desc",
            "primary_release_year": prev_year,
            "page": 1
        })
    ]

    tv_endpoints = [
        (f"{BASE_URL}/tv/on_the_air", {"page": 1, "language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/tv/on_the_air", {"page": 2, "language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/trending/tv/day", {"language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/trending/tv/week", {"language": "es-MX", "api_key": TMDB_API_KEY}),
        (f"{BASE_URL}/discover/tv", {
            "api_key": TMDB_API_KEY,
            "language": "es-MX",
            "sort_by": "popularity.desc",
            "first_air_date.lte": today_str,
            "with_genres": "16",
            "with_origin_country": "JP",
            "page": 1
        }),
        (f"{BASE_URL}/discover/tv", {
            "api_key": TMDB_API_KEY,
            "language": "es-MX",
            "sort_by": "first_air_date.desc",
            "first_air_date.lte": today_str,
            "vote_count.gte": 10,
            "page": 1
        })
    ]

    root_dir = os.path.dirname(os.path.dirname(__file__))
    estrenos_path = os.path.join(root_dir, "estrenos.json")
    peliculas_path = os.path.join(root_dir, "peliculas.json")
    daily_public_path = os.path.join(root_dir, "public", "data", "daily-estrenos.json")

    # Caché previa de trailerKeys para no repetir llamadas innecesarias a TMDB
    existing_trailers = {}
    if os.path.exists(estrenos_path):
        try:
            with open(estrenos_path, "r", encoding="utf-8") as f:
                for old in json.load(f):
                    if old.get("id") and old.get("trailerKey"):
                        existing_trailers[old["id"]] = old["trailerKey"]
        except Exception:
            pass

    for url, params in movie_endpoints:
        data = fetch_json(url, params)
        if data and "results" in data:
            for item in data["results"]:
                tmdb_id = item.get("id")
                dedup_key = f"movie-{tmdb_id}"
                if not tmdb_id or dedup_key in seen_ids:
                    continue
                poster_path = item.get("poster_path")
                title = item.get("title") or item.get("original_title")
                overview = item.get("overview", "")
                release_date = item.get("release_date", "") or ""
                year = release_date.split("-")[0] if release_date else str(current_year)

                if not poster_path or not title or year not in valid_years:
                    continue
                if release_date and release_date > today_str:
                    continue  # Aún no estrenada

                seen_ids.add(dedup_key)
                rating = round(item.get("vote_average", 0), 1)
                trailer_key = existing_trailers.get(dedup_key) or fetch_trailer_key("movie", tmdb_id)
                is_estreno = bool(release_date and release_date >= cutoff_estreno and release_date <= today_str) or year == str(current_year)

                raw_items.append({
                    "id": dedup_key,
                    "titulo": title.strip(),
                    "tipo": "pelicula",
                    "tmdbId": tmdb_id,
                    "imdbId": "",
                    "descripcion": overview.strip() if overview else f"Ver {title} online en streaming gratis en FilmTV.",
                    "categoria": get_genre_name(item.get("genre_ids")),
                    "poster": f"https://image.tmdb.org/t/p/w500{poster_path}",
                    "año": year,
                    "fechaEstreno": release_date,
                    "esEstreno": is_estreno,
                    "trailerKey": trailer_key,
                    "valoracion": rating if rating > 0 else 7.2,
                    "idioma": "Latino / Sub",
                    "duracion": "N/A",
                    "actualizadoEl": today_str
                })
        time.sleep(0.15)

    for url, params in tv_endpoints:
        data = fetch_json(url, params)
        if data and "results" in data:
            for item in data["results"]:
                tmdb_id = item.get("id")
                genres = item.get("genre_ids") or []
                countries = item.get("origin_country") or []
                is_anime = (16 in genres and "JP" in countries)
                dedup_key = f"anime-{tmdb_id}" if is_anime else f"serie-{tmdb_id}"
                alt_key = f"serie-{tmdb_id}"
                if not tmdb_id or dedup_key in seen_ids or alt_key in seen_ids:
                    continue
                poster_path = item.get("poster_path")
                title = item.get("name") or item.get("original_name")
                overview = item.get("overview", "")
                first_air_date = item.get("first_air_date", "") or ""
                year = first_air_date.split("-")[0] if first_air_date else str(current_year)

                if not poster_path or not title or year not in valid_years:
                    continue
                if first_air_date and first_air_date > today_str:
                    continue

                seen_ids.add(dedup_key)
                rating = round(item.get("vote_average", 0), 1)
                trailer_key = existing_trailers.get(dedup_key) or existing_trailers.get(alt_key) or fetch_trailer_key("tv", tmdb_id)
                is_estreno = bool(first_air_date and first_air_date >= cutoff_estreno and first_air_date <= today_str) or year == str(current_year)

                raw_items.append({
                    "id": dedup_key,
                    "titulo": title.strip(),
                    "tipo": "anime" if is_anime else "serie",
                    "tmdbId": tmdb_id,
                    "imdbId": "",
                    "descripcion": overview.strip() if overview else f"Ver {title} online en streaming gratis en FilmTV.",
                    "categoria": get_genre_name(genres, countries),
                    "poster": f"https://image.tmdb.org/t/p/w500{poster_path}",
                    "año": year,
                    "fechaEstreno": first_air_date,
                    "esEstreno": is_estreno,
                    "trailerKey": trailer_key,
                    "valoracion": rating if rating > 0 else 7.5,
                    "idioma": "Latino / Sub",
                    "duracion": "N/A",
                    "actualizadoEl": today_str
                })
        time.sleep(0.15)

    # Ordenar por fecha de estreno más reciente primero
    raw_items.sort(key=lambda x: x.get("fechaEstreno") or "", reverse=True)
    print(f"Total estrenos/actualizaciones recolectados hoy ({today_str}): {len(raw_items)}")

    if len(raw_items) > 0:
        with open(estrenos_path, "w", encoding="utf-8") as f:
            json.dump(raw_items, f, ensure_ascii=False, indent=2)

        os.makedirs(os.path.dirname(daily_public_path), exist_ok=True)
        with open(daily_public_path, "w", encoding="utf-8") as f:
            json.dump({
                "date": today_str,
                "updatedAt": now_utc.isoformat(),
                "count": len(raw_items),
                "items": raw_items
            }, f, ensure_ascii=False)

        # Fusionar nuevos descubrimientos en peliculas.json para que el catálogo siga creciendo día a día
        if os.path.exists(peliculas_path):
            try:
                with open(peliculas_path, "r", encoding="utf-8") as f:
                    master = json.load(f)
                master_ids = {str(m.get("id")) for m in master}
                added = []
                for it in raw_items:
                    check_id = it["id"]
                    alt = check_id.replace("anime-", "serie-")
                    if check_id not in master_ids and alt not in master_ids:
                        master_ids.add(check_id)
                        added.append({
                            "id": it["id"],
                            "titulo": it["titulo"],
                            "tipo": "serie" if it["tipo"] == "anime" else it["tipo"],
                            "tmdbId": str(it["tmdbId"]),
                            "imdbId": "",
                            "descripcion": it["descripcion"],
                            "categoria": it["categoria"],
                            "poster": it["poster"],
                            "año": it["año"],
                            "valoracion": str(it["valoracion"]),
                            "trailerKey": it.get("trailerKey", ""),
                            "fechaEstreno": it.get("fechaEstreno", "")
                        })
                if added:
                    master = added + master
                    with open(peliculas_path, "w", encoding="utf-8") as f:
                        json.dump(master, f, ensure_ascii=False)
                    print(f"Agregados {len(added)} títulos nuevos a peliculas.json (Total: {len(master)})")
            except Exception as e:
                print(f"Error fusionando en peliculas.json: {e}")


if __name__ == "__main__":
    scrape_estrenos()
