# Киносвайп для семьи

Семейное голосование за фильмы: тур 1 — свайпы «хочу / нет», тур 2 — оценки 1–5 для фильмов, которые понравились всем.

## Запуск на домашнем сервере (Docker)

```bash
git clone -b claude/clever-dijkstra-unlmu9 https://github.com/BorodatijPeresvet/HTML_CATA.git
cd HTML_CATA/movie-swipe
docker compose up -d --build
```

Откройте `http://<адрес-сервера>:8088` на любом телефоне в домашней сети.
Голоса хранятся в томе `kinoswipe-data` (файл `/data/state.json`) и общие для всех устройств.
Порт меняется в `docker-compose.yml` (`"8088:8080"`).

Обновление: `git pull && docker compose up -d --build`.

Без Docker: `node server.js` (Node 18+), порт через `PORT`, папка данных через `DATA_DIR`.

## Что внутри

- `index.html` — всё приложение (HTML/CSS/JS, без сборки).
- `posters/` — постеры (из Википедии).
- `server.js` — маленький сервер без зависимостей: отдаёт страницу и хранит голоса (`/api/state`).

Кнопка «Дописать описания с помощью Claude» работает только в версии на claude.ai.
Сервер не имеет авторизации — держите его в домашней сети, не открывайте в интернет.
