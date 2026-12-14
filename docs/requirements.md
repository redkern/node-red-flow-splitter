# Вимоги і трасування

Джерело: ТЗ "@redkern/node-red-flow-splitter" (5 жовт. 2026). Кожен ID нижче покритий тестом, бенчмарком або перевіркою в `scripts/` (`npm run verify:requirements` падає, якщо ні).

| ID | Суть | Реалізація |
|---|---|---|
| FS-FMT-0 | Єдиний формат 1.0.0 - JSON; `yaml`, порожнє чи невідоме значення дає JSON з warn | `lib/project.js` |
| FS-FMT-1 | `<slug>--<id8>`, колізія id8 -> id12 для обох, незалежно від порядку | `lib/naming.js` |
| FS-FMT-2 | Транслітерація кирилиці, `[a-z0-9-]`, максимум 48 | `lib/slug.js` |
| FS-FMT-3 | Порядок табів лише в `tabs-order.json` | `lib/split.js` |
| FS-FMT-4 | Ноди за ID, стабільний порядок ключів | `lib/canonical.js` |
| FS-FMT-5 | 2 пробіли, LF, фінальний перевід рядка, UTF-8 без BOM | `lib/canonical.js` |
| FS-FMT-6 | YAML не входить в 1.0.0 | `lib/project.js` |
| FS-FMT-7 | Атомарний запис: tmp у тій самій теці + rename | `lib/fsops.js` |
| FS-FMT-8 | Екстракція коду: `.js`, `.initialize.js`, `.finalize.js`, `.md`, `.html`/`.mustache`, `.vue`/`.html`, посилання `{"$file": ...}` | `lib/extract.js`, `lib/split.js` |
| FS-FMT-9 | Секрети ніколи не потрапляють у src/ | `lib/canonical.js` |
| FS-FMT-10 | `manifest.json`: formatVersion, SHA-256 файлів і стану, час, хост; лише при зміні файлів | `lib/manifest.js`, `lib/engine.js` |
| FS-SPL-1 | Обробник `flows:started` лише ставить задачу | `lib/runtime.js` |
| FS-SPL-2 | flows/nodes: таби з diff; full/reload: усі, запис лише змінених | `lib/engine.js` |
| FS-SPL-3 | Fingerprint і екстракція на таб | `lib/engine.js` |
| FS-SPL-4 | Не більше одного запущеного і одного очікуваного проходу | `lib/engine.js` |
| FS-SPL-5 | Видалення і перейменування табу торкаються лише його файлу і теки | `lib/engine.js` |
| FS-BOOT-1 | Старт: одне асинхронне читання src/, без записів, якщо все збігається | `lib/engine.js` |
| FS-BOOT-2 | flows.json новіший за маніфест -> повний прохід | `lib/engine.js` |
| FS-BOOT-3 | Без автоматичного відновлення flows.json на старті | `lib/engine.js` |
| FS-POD-1 | Lock через O_EXCL, hostname і час, оновлення кожні 10 с | `lib/lock.js` |
| FS-POD-2 | Lock старший за 60 с автоматично очищує лише master після підтвердження Kubernetes, що записаний Pod UID завершився/зник; без API, identity або RBAC lock лишається fail-closed; після recovery master перечитує `src/` | `lib/kubernetes.js`, `lib/lock.js`, `lib/engine.js` |
| FS-POD-3 | Под без lock не пише, а повторює; одночасний старт не пише | `lib/engine.js` |
| FS-POD-4 | Fencing перед кожною порцією записів | `lib/lock.js`, `lib/engine.js` |
| FS-DRIFT-1 | Дрейф = хеш файлу не збігається з маніфестом | `lib/verify.js` |
| FS-DRIFT-2 | `onDrift`: report (дефолт) або overwrite | `lib/engine.js` |
| FS-DRIFT-3 | `GET /redkern/splitter/status` з дрейфом і власником lock | `lib/runtime.js` |
| FS-AUD-1 | `audit.jsonl`, рядок лише для проходу зі змінами | `lib/engine.js` |
| FS-AUD-2 | Окремі записи для дрейфу, lock і помилок запису | `lib/engine.js` |
| FS-AUD-3 | Ротація за розміром | `lib/audit.js` |
| FS-AUD-4 | Автор з audit-події `flows.set` через `RED.log.addHandler` | `lib/runtime.js` |
| FS-AUD-5 | Той самий запис у структурований лог `[redkern:splitter]` | `lib/runtime.js` |
| FS-REL-1 | `POST /redkern/splitter/reload`, вимкнений за замовчуванням | `lib/runtime.js` |
| FS-REL-2 | Лише через публічний `POST /flows` (v2, rev, токен викликача) | `lib/reload.js` |
| FS-CLI-1 | `redkern-flow-splitter build` | `bin/`, `lib/build.js` |
| FS-CLI-2 | `redkern-flow-splitter verify`, ненульовий код при розбіжності | `bin/`, `lib/verify.js` |
| FS-CLI-3 | `redkern-flow-splitter migrate` з 1.3.x | `bin/`, `lib/migrate.js` |
| FS-PRJ-1 | Тека активного проєкту Node-RED Projects | `lib/project.js` |
| FS-PRJ-2 | Плагін не комітить | `scripts/check-runtime-apis.js` |
| FS-PRJ-3 | Сайдбар: "завершено" з хешем або "запис триває" | `plugin.html` |
| FS-PRJ-4 | `.gitattributes`: `flows.json -diff linguist-generated=true` | `lib/project.js` |
| FS-PRJ-5 | Опція `ignorePositionChanges` зберігає останні перевірені координати в `src/`, попереджає про застарілий layout | `lib/engine.js`, `lib/project.js` |
| FS-PRJ-6 | Опція `collapseMetadataDiff` керує блоком `gitlab-generated` для manifest/audit | `lib/project.js` |
| FS-CLI-4 | За `ignorePositionChanges` verify ігнорує лише координати canvas-нод і звітує про них | `lib/verify.js`, `bin/` |
| FS-PERF-1 | Хеші в пам'яті, без читань під час деплою | `lib/engine.js` |
| FS-PERF-2 | Лише `fs/promises` через `createLimiter` kit, паралельність 8 | `lib/fsops.js` |
| FS-PERF-3 | mkdir один раз на теку | `lib/fsops.js` |
| FS-PERF-4 | Групування за один прохід O(N) | `lib/split.js` |
| FS-PERF-5 | Блокування event loop < 20 мс; reference benchmark: рух однієї ноди < 100 мс завершення | `lib/engine.js`, `bench/bench.js` |
| FS-SEC-1 | Роути через `createRouteRegistry` kit з правами | `lib/runtime.js` |
| FS-SEC-2 | Шляхи лише з slug і ID, вихід за src/ відхиляється | `lib/naming.js`, `lib/build.js` |
| FS-SEC-3 | Помилки назовні без стеку і шляхів | `lib/engine.js` |
| FS-STD-1 | kit: `init`, `plugin()`, атомарні записи | `lib/runtime.js` |
| FS-STD-2 | node-red лише в devDependencies, files, CHANGELOG, тести strict, Node >= 22, Node-RED >= 4.1.0 < 6 | `package.json`, `scripts/check-pack.js` |
| FS-STD-3 | Без flows-file-manager | `scripts/check-runtime-apis.js` |
| FS-STD-4 | `REDKERN_SPLITTER_ENABLED=false` вимикає плагін | kit `init` |
| FS-UI-1 | Сайдбар: `fa-code-fork`, бузкова смуга, змінні теми, message catalog, стан формою і текстом | `plugin.html`, `locales/` |
