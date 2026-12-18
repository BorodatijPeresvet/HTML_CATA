# Киносвайп для семьи

Семейное голосование за фильмы: тур 1 — свайпы «хочу / нет», тур 2 — оценки 1–5 для фильмов, которые понравились всем.

## Запуск на домашнем сервере (Docker)

```bash
git clone -b claude/clever-dijkstra-unlmu9 https://github.com/BorodatijPeresvet/HTML_CATA.git
cd HTML_CATA/movie-swipe
docker compose up -d --build
```

Откройте `http://<адрес-сервера>:8088` на любом телефоне в домашней сети.
Голоса, участники и свои фильмы хранятся в базе SQLite в томе `kinoswipe-data` (файл `/data/kinoswipe.db`) и общие для всех устройств.
Старый `state.json`, если он был, переносится в базу при первом запуске и переименовывается в `state.json.migrated`.
Порт меняется в `docker-compose.yml` (`"8088:8080"`).

Обновление: `git pull && docker compose up -d --build`.

Без Docker: `node server.js` (Node 22.5+, нужен встроенный `node:sqlite`), порт через `PORT`, папка данных через `DATA_DIR`.

## Что внутри

- `index.html` — всё приложение (HTML/CSS/JS, без сборки).
- `posters/` — постеры (из Википедии).
- `server.js` — маленький сервер без зависимостей: отдаёт страницу и хранит данные (`/api/state`) в SQLite.
- `lookup.js` — название, год и описание по ссылке (`/api/lookup?url=…`): IMDb, Кинопоиск, Letterboxd и TMDb
  ищутся по номеру фильма в Wikidata (сами сайты серверу страницы не отдают), описание — из русской Википедии;
  другие сайты — по `og:title` страницы (только публичные адреса, не домашняя сеть). Нужен выход в интернет из контейнера.

## База данных

Таблицы в `kinoswipe.db`:

- `movies` — свои фильмы семьи (импорт на вкладке «Фильмы»): `title`, `year`, `url`, `source`, `description`, `data` (весь объект), `added_at`.
- `members` — участники и их голоса (`data`: `name`, `r1`, `r2`).
- `meta` — `settings` (какие подборки включены) и `rev` (номер версии для синхронизации).
- `lookups` — что нашлось по ссылкам, чтобы одну ссылку не искать дважды.

Посмотреть свои фильмы:

```bash
docker exec kinoswipe node --disable-warning=ExperimentalWarning -e "const d=new (require('node:sqlite').DatabaseSync)('/data/kinoswipe.db');console.table(d.prepare('select title,year,url from movies').all())"
```

Кнопка «Дописать описания с помощью Claude» работает только в версии на claude.ai.
Сервер не имеет авторизации — держите его в домашней сети, не открывайте в интернет.
