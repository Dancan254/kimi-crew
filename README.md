[![Kimi Crew. Agents do the work, you approve what ships. Runs on your machine. An early version.](docs/images/banner.png)](#see-it-work)

<div align="center">

**A coordinator that gives Kimi Code a task and checks the result itself.**<br>
Workers build in their own copy of your repo. Nothing is committed or sent as a pull request until you approve it.

### [See it work →](#see-it-work)

[How it works](#how-it-works) · [Status](#where-it-stands) · [API and CLI](docs/control-api.md) · [Voice](docs/voice.md)

</div>

> An independent community project. It isn't an official Kimi or Moonshot AI product, and they don't endorse it.

## How it works

![Four steps. Plan: you approve the written spec. Build: a worker edits its own copy. Check: tests rerun, then a review. Deliver: you approve the commit and the pull request.](docs/images/how-it-works.png)

An agent saying "done" isn't proof here. Kimi Crew reruns the checks itself, and a separate reviewer reads the change. The commit must match the reviewed diff byte for byte.

It never merges, never deploys and never pushes to your default branch. [The full safety model](docs/architecture.md#safety-model)

## See it work

You need Node.js 22.22+, Git, Java 17+ and Maven, on Linux with [bubblewrap](https://github.com/containers/bubblewrap).

```bash
npm ci
npm test
npm run demo
```

The demo takes a small URL shortener with a real bug: two people can get the same short code. Kimi Crew reproduces it, applies the fix in a separate copy, reruns the tests, reviews the change, then stops and waits for you. It prints where to find the evidence. It doesn't commit or push anything.

The demo's worker is a **scripted stand-in**, not a live Kimi run. The first run may download Spring Boot dependencies.

## Use it on your repos

You also need Kimi Code 2.10.1 or newer, and the GitHub CLI signed in to open pull requests.

```bash
cp repositories.example.json repositories.json   # then list your own repos in it

export KIMI_CREW_REPOSITORIES="$PWD/repositories.json"
export KIMI_CREW_TOKEN='replace-with-a-long-random-token'
export KIMI_CREW_DB="$PWD/.crew/crew.db"
export KIMI_CREW_EXECUTION=true
npm start
```

Open the address it prints. From there you can give it tasks, watch the workers, correct them midway and approve changes, by typing or by [voice](docs/voice.md). It only listens on your own machine. Don't expose it to a network you don't trust.

[All settings, routes and commands](docs/control-api.md)

## Where it stands

It works, one task at a time, but it's **early and not ready for production**.

- **Proved:** a full run with real Kimi planning, building, review and commit, on a small throwaway Node project. The pull request step used a stand-in.
- **Caught:** on a real Spring Boot repo, the final check rejected Kimi's work because its test commands had run zero tests. The task stayed blocked, as it should.
- **Not proved yet:** a real GitHub pull request with CI, and voice with a physical microphone.

[The full record](docs/status.md) · [Live integration notes](docs/feasibility.md)

## License

[MIT](LICENSE)
