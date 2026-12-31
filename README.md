# Sharding lab: modulo vs hash ring

Brief 01 from my System Design Build Plan ([docs/BRIEF.md](docs/BRIEF.md)). Language: TypeScript.

There is a short video of this lab at [idarshan18.com/work](https://www.idarshan18.com/work). [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) explains the idea and the code.

## Run

    make up      # build and start five Postgres shards (9011-9015) and the app on localhost:8001
    make test    # run the tests
    make dev     # run the server on the host with node --watch (page on :8001)
    make down    # stop and wipe local data

## What this shows

Five Postgres shards behind a router. With modulo routing (`id % N`) adding a fourth shard changes the shard of 7,499 of 10,000 rows, because almost every id has a new remainder. A hash ring (100 virtual nodes per shard, first node clockwise from the key's hash) moves only the new shard's share, about 2,500, and every moved row goes to the new shard. The migration is safe by construction: it pauses writes, records the move, copies rows to their new shard (re-runnable `ON CONFLICT DO NOTHING`), switches the routing, and only then deletes the old copies, so a crash at any point leaves every row on at least one shard and a restart finishes the job. The failure to inject is that crash: stop the migration between copy and delete (test 24) and check that the restart leaves no duplicates and no lost rows, then change `RING_SEED` or the vnode count and watch the balance and move-count tests break.

## What I learned by breaking it

Not written yet. I fill this in after step 5 of [WALKTHROUGH.md](WALKTHROUGH.md).

## How this was built

I made this lab to learn the topic. I chose it and directed the work. Claude, an AI assistant, wrote the code and the docs. It is inspired by [sharding](https://github.com/DarshanGupta17/sharding).

The study notes are for me to write, not Claude: "Core rule in my own words" and the predictions in [PLAN.md](PLAN.md), and "What I learned by breaking it" above. Blank ones are still to do.

## Licence

[MIT](LICENSE).
