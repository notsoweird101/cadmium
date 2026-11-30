# Learn Redis by following a real CADmium request

**What changed:** the FastAPI endpoint `GET /api/models/{model_id}` can now use Redis for one small part of its response: the **revision summaries of a currently public model**. Redis is optional and off until `CADMIUM_REDIS_URL` is set. There is no frontend change, database migration, or production cutover.

## 1. What Redis is — and what it isn't here

Think of Redis as a Python `dict` that lives in **its own server process**. Your API can ask it for a key and put a value under that key. Another API instance can open a connection to the same Redis and get the same value. With a normal Python dict, instance A and instance B each have their own memory: A can't warm B's cache.

| Name | What it means in this project |
|---|---|
| Redis server | The separate process running `redis-server`; holds this cache in memory. |
| `redis-py` | The Python package FastAPI uses to talk to that process. Installing the package does **not** start Redis. |
| `redis-cli` | A terminal client that lets you send Redis commands by hand. |
| Supabase/PostgreSQL | The source of truth for current model access, revision numbers and revision data. |
| Supabase Storage | The source for the actual CAD files, the GLB preview and the pictures. Redis does not hold any of those files. |

We use Redis as a **disposable cache of copies**, not as a replacement database, an auth provider, a queue, or a place to save work permanently. If the entire Redis cache is lost, CADmium can rebuild it from the database. Redis can also be configured for other roles and persistence; those are deliberately not used in this lab.

## 2. Understand the three basic commands

- `GET key` asks for a value. A **hit** means Redis had the value we wanted. A **miss** means it didn't (for example, the key has never been written or already expired).
- `SET key value EX 60` stores a value and sets an expiry of 60 seconds in one command. `EX` uses **seconds**, not milliseconds. An ordinary `SET` without an expiry would not create this TTL. A normal `GET` does **not** reset the clock.
- `TTL key` shows the remaining lifetime in seconds. `-2` means the key does not exist; `-1` means it exists but has no expiry. Expiration is time-based. **Eviction** is different: Redis may drop a key *early* if its memory limit is reached and its configured policy permits eviction. Both simply become a miss to the API.

Run a hands-on example in [step 7](#7-start-redis-and-try-it). Redis won't query PostgreSQL for us when there is a miss. The Python code makes that decision. This design is called **cache-aside**.

## 3. Why the cache is small on purpose

When you open a model, the API returns a `versions` list as part of a larger response. A revision summary is a row with fields like its revision number, label, notes, and part count. Multiple people opening a publicly listed model can share exactly the same list after they pass the current permission check. The database normally appends a revision instead of rewriting these summaries. That's a good starting point for caching.

| We reuse from Redis | We do **not** reuse from Redis |
|---|---|
| `id`, `number`, `label`, `notes`, `created_at`, `part_count`, `tri_count`, `bbox` for listed-public revisions | Login state, visibility or block decisions, private/unlisted revisions, signed upload/download URLs, exact revision records with Storage paths, annotations, profiles, the Explore catalog, entire HTTP responses |

Signed URLs are temporary capabilities: anyone with a valid link can use it until it expires. The API generates them through the existing Storage path and does not put them into this cache. The API still sends `Cache-Control: private, no-store` to callers. An internal FastAPI-to-Redis cache and HTTP/browser caching are separate things.

## 4. Follow one request from start to finish

```text
Browser → Next.js same-origin relay → FastAPI
   FastAPI → Supabase: "Can this caller see this model right now?"
       no or unknown model → 404 (do not touch Redis)
       permitted but private/unlisted → read the revisions from Supabase
       permitted and public:
           FastAPI → Redis GET key
               HIT  → use the validated revision-list copy
               MISS → read the list from Supabase, then try Redis SET ... EX 60
               REDIS DOWN → read the list from Supabase without using Redis
   FastAPI → Storage and other live queries → full response to the browser
```

1. **First visit (cold cache).** `visible_model()` calls the existing `get_visible_model` RPC in Supabase, using the caller's identity. FastAPI takes the model ID, *current* revision number and visibility from that live result, not from the browser. Finding no cached list, it requests only the revision summary columns, applying Supabase row-level security and the upper bound `number <= current_version`. That cap means a concurrent revision commit can't put version 6 under the key for version 5. Finally it validates the returned list, writes a short-lived JSON copy to Redis, and responds with the regular API response.
2. **Second visit (warm cache).** Supabase still answers the access question. FastAPI now finds the same key, validates the cached JSON, and skips **the revision-list database query**. It still loads live annotations, profile attribution, and signed URLs. If you pick an older exact revision with `?version=...`, the exact revision record is still read live, scoped to the same model.
3. **Expired or missing key.** Redis no longer has a usable copy, so the request is a miss again. FastAPI reads Supabase and repopulates the key. The client doesn't need to know whether this happened.
4. **Redis failure.** If a command errors or runs past its **150 ms budget**, FastAPI serves data from Supabase instead. It pauses Redis attempts for about **5 seconds in that API process**, so every request doesn't pay the same timeout. After the pause, a later request tries Redis again. A `SET` that fails after a successful database read does not fail the response. This is different from Supabase being down: the live permission check can't be skipped, so Redis will not stand in for a failed authorization check.

The first and second requests produce the same shape of API response; their signed URL values can differ because signing is still live.

## 5. Read the code in this order

1. [`pyproject.toml`](pyproject.toml) and [`uv.lock`](uv.lock): the async client comes from the `redis` package. `uv run --locked` installs the recorded dependencies reproducibly.
2. [`config.py`](cadmium_api/config.py): reads the optional server URL, namespace, and TTL from environment variables. In `redis://127.0.0.1:16379/0`, `127.0.0.1` is your machine, `16379` is our local lab port, and `/0` is the Redis database index, **not** a Postgres database or an isolation boundary. `rediss://` enables TLS for a remote connection. Leave the URL blank to switch caching off.
3. [`main.py`](cadmium_api/main.py): FastAPI's **lifespan** creates one Redis client and a pool of up to 16 reusable connections per API process (no per-request client, no mandatory startup `PING`). The initial connection is lazy, and shutdown calls `aclose()`. [`deps.py`](cadmium_api/deps.py) makes that shared client wrapper available in the route's `Context`.
4. [`features/models.py`](cadmium_api/features/models.py): the route checks access, chooses whether Redis is appropriate, and defines `load_versions()` as the fallback. This function contains the actual PostgREST read, so on a hit it isn't called at all.
5. [`cache.py`](cadmium_api/cache.py): `get_or_load()` owns the pattern: attempt `GET`, validate a hit, otherwise load from the database and attempt `SET` with expiration. `await` lets FastAPI's event loop work on other requests while it waits on Redis I/O. A strict Pydantic schema limits stored fields; an invalid value acts like a miss. Empty lists, unexpected shapes, and values bigger than 256 KiB are not written. The live DB result is still returned if it couldn't be cached. The SQL query itself is bounded to 1,000 summaries.

The core idea, with validation and error handling omitted for clarity:

```python
# The calling route has already authorized this public model for this request.
value = await redis.get(key)
if value is not None:
    return decode_json(value)

rows = await load_versions()            # Only called on a miss or fallback.
await redis.set(key, encode_json(rows), ex=60)
return rows
```

The real code catches failures of **Redis**, not of the database. A DB error is not treated as the absence of data and isn't cached.

## 6. How changes become visible: keys, TTL, and authorization

A key looks like:

```text
cadmium:local:<project-hash>:public-revisions:v1:<model-uuid>:5
```

- `local` is `CADMIUM_REDIS_NAMESPACE`. Use a different one for staging and production. The project hash (first 16 hex characters of SHA-256 of the Supabase origin, without a trailing slash) prevents accidentally sharing copies between different projects using the same namespace. Neither is a substitute for network protection or a Redis ACL.
- `v1` is the **cache schema version**. Change it if the cached layout or the meaning of the projection changes incompatibly.
- `5` is the **model's current CAD revision**, not the schema version. It comes from the live access query even when you open a historical revision.

**New revision:** PostgreSQL atomically commits version 6 and updates the current pointer. The next read asks for key `...:6`, so it can't get the cached version-5 list. The old key doesn't need a synchronous `DEL`; its TTL removes it. If an operator manually changes a revision row without a new revision number, a warm copy can last until TTL. The normal app appends revisions instead.

**Visibility or block changes:** A model can become private while its once-public copy is still in Redis. The next request must pass the live Supabase check, and only a currently public model uses this cache. A guest is denied immediately according to that check; a permitted private or known-unlisted read uses the database. Old bytes in Redis are not an access grant. As before, a request that already passed authorization can race with a concurrent change, and signed URLs that have already been issued can live until their own expiry. The Redis TTL does not control either of those things.

## 7. Start Redis and try it

From the workspace root, change into the backend directory. **Option A — Docker with the Compose plugin and a running Docker engine**:

```sh
cd cadmium/backend
docker compose -p cadmium-redis-lab -f compose.redis.yml up -d redis
docker compose -p cadmium-redis-lab -f compose.redis.yml exec redis redis-cli PING
```

Wait for `PONG`. This Compose service publishes only `127.0.0.1:16379` on the host, uses a `64mb` Redis memory setting and an `allkeys-lru` eviction policy, and doesn't persist cache data. It's a local lab, not a production configuration.

**Option B — native Redis**: if the commands are missing on macOS and you use Homebrew, install them with [`brew install redis`](https://formulae.brew.sh/formula/redis). You don't need to register a background service for this lab. In one terminal leave the command below running; in another run the client commands. `Ctrl-C` stops the lab process you started.

```sh
redis-server --bind 127.0.0.1 --port 16379 --save '' --appendonly no \
  --maxmemory 64mb --maxmemory-policy allkeys-lru
```

For either option, run these on a **disposable local Redis only**. With native `redis-cli`, use:

```sh
redis-cli -p 16379 SET cadmium:practice:gear '{"revision":1}' EX 30
redis-cli -p 16379 GET cadmium:practice:gear
redis-cli -p 16379 TTL cadmium:practice:gear
```

If only the Docker CLI is installed, replace `redis-cli -p 16379` with `docker compose -p cadmium-redis-lab -f compose.redis.yml exec redis redis-cli`. After 30 seconds, `GET` returns `(nil)` and `TTL` returns `-2`. This practice key is unrelated to the CADmium API. Never use `FLUSHALL` or broad deletions to experiment on a shared server.

## 8. Run the actual FastAPI lab — no Supabase credentials

Keep Redis running, and from `cadmium/backend` run:

```sh
CADMIUM_TEST_REDIS_URL=redis://127.0.0.1:16379/0 \
  uv run --locked --python 3.11 pytest -q -s tests/test_revision_cache.py -k real_redis_walkthrough
```

This uses real FastAPI application instances and real Redis commands, but a disposable in-memory **Supabase HTTP fixture**, not a cloud database. You should see lines for **MISS**, **HIT on a different API instance**, **REVISION CHANGED**, **EXPIRED**, and **MADE PRIVATE**. The fixture uses a 3-second TTL so you can watch expiration without waiting a minute. A randomized namespace is used and the test only deletes its own two keys. By default, the test requiring a Redis server is skipped; the other cache and backend tests are runnable without one.

**Try the site in a disposable staging setup:** in the FastAPI environment (not `NEXT_PUBLIC_*`), set:

```dotenv
CADMIUM_REDIS_URL=redis://127.0.0.1:16379/0
CADMIUM_REDIS_NAMESPACE=local
CADMIUM_REDIS_TTL_SECONDS=60
```

Start the normal [FastAPI and Next.js processes](README.md#local-development) with that staging setup. Open the same listed-public cloud model twice. With a local `redis-cli`, `redis-cli -p 16379 --scan --pattern 'cadmium:local:*:public-revisions:*'` lists relevant keys without enumerating all keys in one blocking command. Copy the exact key into `redis-cli -p 16379 TTL '<key>'`. The bundled guest samples don't require cloud connectivity; without any real public model from Supabase, browsing them alone cannot populate the revision cache. Use the test lab if you don't want to configure a staging project.

When done with the Docker lab, run `docker compose -p cadmium-redis-lab -f compose.redis.yml down`. Disable the app cache anytime by leaving `CADMIUM_REDIS_URL` blank and restarting FastAPI. Neither action changes PostgreSQL.

## 9. What this proves — and what to measure next

Verified locally: **31 Python tests** including the real Redis exercise, plus **73 TypeScript unit tests** and type checking. A separate loopback test with **two independent Uvicorn processes** showed that A's miss warmed B's cache. After stopping the actual Redis process in that test, B still returned HTTP 200 through its Supabase fixture. Test Redis was the official Redis 8.12.0 server run natively; no production services were accessed and the Docker Compose container was not run here.

This proves we can skip a redundant query on a hit. It does **not** prove a production latency or throughput improvement. A miss adds Redis I/O, separate from the database work. If repeated public model reads become important, measure request p95, revision-query count, cache hit ratio, Redis timeouts, and evictions under a representative load. Redis `INFO stats` counts server-wide hits and misses, including tests and other keys, so it is not automatically a CADmium endpoint metric. Concurrent cold misses can each read the DB; this first implementation deliberately has no distributed lock. Add one only if you measure a stampede worth fixing.

For a hosted rollout, keep a dedicated Redis deployment private and authenticated, prefer TLS (`rediss://`) over the network, use a deployment-specific namespace and follow the staging checklist. Store the URL only in API-server secrets; never expose a password in browser variables, logs, or CLI screenshots. Redis stays optional for FastAPI readiness and is not a job queue in this design.

Redis reference: [cache-aside](https://redis.io/docs/latest/develop/use-cases/cache-aside/), [`SET`](https://redis.io/docs/latest/commands/set/), [`TTL`](https://redis.io/docs/latest/commands/ttl/), and [async redis-py](https://redis.io/docs/latest/develop/clients/redis-py/async/).
