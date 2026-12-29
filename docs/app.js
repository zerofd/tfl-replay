const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MODE_NAMES = {
  "dlr": "DLR",
  "elizabeth-line": "Elizabeth line",
  "national-rail": "National Rail",
  "overground": "Overground",
  "tube": "Tube",
  "lifts": "Lifts",
};

const state = {
  datasets: {
    fixture: null,
    live: null,
  },
  activeKey: "fixture",
  data: null,
  station: null,
  index: 0,
  timer: null,
};

const $ = (id) => document.getElementById(id);

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function fmtShort(iso) {
  const date = new Date(iso);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${hours}:${minutes}`;
}

function fmtDay(iso) {
  const date = new Date(iso);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

function fmtLong(iso) {
  const date = new Date(iso);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${hours}:${minutes} UTC`;
}

function modeName(mode) {
  return MODE_NAMES[mode] || mode;
}

function hydrateDataset(raw) {
  if (!raw || !Array.isArray(raw.frame_notices)) {
    return raw;
  }
  const modes = raw.meta.modes || [];
  const frames = raw.frames || [];
  const stationCount = raw.stations.length;
  const noticesByStationFrame = Array.from({ length: stationCount }, () =>
    Array.from({ length: frames.length }, () => []),
  );

  raw.frame_notices.forEach((rows, frameIndex) => {
    for (const [stationIdx, modeIdx, labelIdx, textIdx] of rows) {
      const station = raw.stations[stationIdx];
      noticesByStationFrame[stationIdx][frameIndex].push([
        modes[modeIdx],
        station.labels[labelIdx],
        textIdx,
      ]);
    }
  });

  const stations = raw.stations.map((station, stationIdx) => {
    const events = [];
    const byFrame = noticesByStationFrame[stationIdx];
    let prevKey = null;

    for (let i = 0; i < frames.length; i += 1) {
      const notices = byFrame[i];
      const frame = frames[i];
      const key = `${JSON.stringify(notices)}|${frame.missing.join(",")}|${frame.failed.join(",")}`;
      const gap = frame.gap_before === true;
      if (!events.length || gap || key !== prevKey) {
        events.push({
          from: i,
          to: i,
          samples: 0,
          notices,
          missing: frame.missing,
          failed: frame.failed,
          gap_before: gap,
        });
        prevKey = key;
      }
      events[events.length - 1].to = i;
      events[events.length - 1].samples += 1;
    }

    return { ...station, events };
  });

  return { ...raw, stations };
}

function stopPlayback() {
  if (state.timer !== null) {
    window.clearInterval(state.timer);
    state.timer = null;
  }
  $("play-btn").textContent = "Play";
}

function setIndex(index) {
  const last = state.data.frames.length - 1;
  if (last < 0) return;
  state.index = Math.max(0, Math.min(last, index));
  $("time-slider").value = String(state.index);
  update();
}

function axisTicks(frames, formatter) {
  if (!frames.length) return [];
  const last = frames.length - 1;
  const indices = last === 0
    ? [0]
    : [0, Math.round(last / 3), Math.round((last * 2) / 3), last];
  return indices.map((idx) => formatter(frames[idx].at));
}

function renderAxis(id, frames, formatter) {
  const axis = $(id);
  axis.replaceChildren();
  for (const label of axisTicks(frames, formatter)) {
    axis.append(node("span", null, label));
  }
}

function renderTabs() {
  const fixtureBtn = $("tab-fixture");
  const liveBtn = $("tab-live");
  const fixture = state.datasets.fixture;
  const live = state.datasets.live;

  if (fixture) {
    const epCount = fixture.episodes.length;
    $("tab-fixture-meta").textContent =
      `${fixture.meta.snapshots} snapshots · ${epCount} conflict${epCount === 1 ? "" : "s"}`;
  }

  if (live && live.meta.snapshots > 0) {
    const epCount = live.meta.total_episodes;
    $("tab-live-meta").textContent =
      `${live.meta.snapshots} snapshots · ${epCount} conflict${epCount === 1 ? "" : "s"} · latest ${fmtShort(live.meta.last)} UTC`;
    liveBtn.disabled = false;
  } else if (live) {
    $("tab-live-meta").textContent = "0 snapshots captured yet";
    liveBtn.disabled = true;
  } else {
    $("tab-live-meta").textContent = "Unavailable (run build_site.py)";
    liveBtn.disabled = true;
  }

  const isFixture = state.activeKey === "fixture";
  fixtureBtn.classList.toggle("is-active", isFixture);
  fixtureBtn.setAttribute("aria-selected", String(isFixture));
  liveBtn.classList.toggle("is-active", !isFixture);
  liveBtn.setAttribute("aria-selected", String(!isFixture));
}

function latestReplayableEpisode(dataset) {
  if (!dataset || !dataset.episodes.length) return null;
  for (let i = dataset.episodes.length - 1; i >= 0; i -= 1) {
    const episode = dataset.episodes[i];
    if (episode.from_index !== null && episode.from_index !== undefined) {
      return episode;
    }
  }
  return null;
}

function renderLiveSummary() {
  const panel = $("live-summary");
  const headline = $("live-headline");
  const stats = $("live-stats");
  const actions = $("live-actions");
  const note = $("live-note");
  const live = state.datasets.live;

  stats.replaceChildren();
  actions.replaceChildren();

  if (!live) {
    headline.textContent = "Live archive metadata is not loaded.";
    note.textContent = "Fetch the data branch into archive/ and run python3 build_site.py to generate docs/live.json.";
    return;
  }

  const meta = live.meta;
  if (!meta.snapshots) {
    headline.textContent = "No live snapshots captured in archive/ yet.";
    note.textContent = "Scheduled captures run via .github/workflows/sample.yml.";
    return;
  }

  const conflictStations = [...new Set(
    live.episodes.map((ep) => ep.replay_station).filter(Boolean),
  )];
  const conflictLabel = meta.total_episodes
    ? `${meta.total_episodes} conflict window${meta.total_episodes === 1 ? "" : "s"} (${conflictStations.join(", ")})`
    : "0 conflicts detected";

  headline.textContent =
    `${meta.snapshots} snapshots · ${fmtShort(meta.first)} → ${fmtLong(meta.last)}`;

  const items = [
    ["Latest capture", fmtLong(meta.last)],
    [
      "Feed health",
      `${meta.complete_snapshots}/${meta.snapshots} complete · ${meta.failed_snapshots} failed · ${meta.lifts_snapshots} lifts`,
    ],
    ["Live contradictions", conflictLabel],
    [
      "Step-free outages",
      `${meta.stations_with_outages} station${meta.stations_with_outages === 1 ? "" : "s"} observed`,
    ],
  ];

  for (const [term, value] of items) {
    const cell = node("div", "live-stat");
    cell.append(node("dt", null, term));
    cell.append(node("dd", null, value));
    stats.append(cell);
  }

  if (state.activeKey === "fixture") {
    const openLive = node("button", "live-btn live-btn-primary", "Explore live archive →");
    openLive.type = "button";
    openLive.addEventListener("click", () => selectDataset("live"));
    actions.append(openLive);

    const latestConflict = latestReplayableEpisode(live);
    if (latestConflict) {
      const jump = node("button", "live-btn", "Replay latest live conflict");
      jump.type = "button";
      jump.addEventListener("click", () => {
        selectDataset("live", {
          stationName: latestConflict.replay_station,
          index: latestConflict.from_index,
        });
        $("replay-title").scrollIntoView({ behavior: "smooth", block: "start" });
      });
      actions.append(jump);
    }
  } else {
    const back = node("button", "live-btn", "← Back to Dec 15–18 fixture");
    back.type = "button";
    back.addEventListener("click", () => selectDataset("fixture"));
    actions.append(back);
  }

  const windowNote = meta.snapshots > meta.replay_snapshots
    ? `Interactive replay holds the latest ${meta.replay_snapshots} of ${meta.snapshots} live snapshots; counts above cover the full archive. `
    : "";
  note.textContent =
    `${windowNote}${meta.gap_count} cadence gap${meta.gap_count === 1 ? "" : "s"} >20 min due to GitHub Actions cron throttling — observed slots only, never extrapolated across gaps.`;
  panel.classList.toggle("is-live-active", state.activeKey === "live");
}

function renderCoverage() {
  const track = $("coverage");
  track.replaceChildren();
  track.style.gridTemplateColumns = `repeat(${state.data.frames.length}, minmax(0, 1fr))`;
  state.data.frames.forEach((frame) => {
    let status = "complete";
    if (frame.failed.length) status = "failed";
    else if (frame.missing.length) status = "missing";
    const details = [];
    if (frame.missing.length) details.push(`missing ${frame.missing.map(modeName).join(", ")}`);
    if (frame.failed.length) details.push(`failed ${frame.failed.map(modeName).join(", ")}`);
    if (frame.lifts) details.push("lifts feed captured");
    const cell = node("span", `cov-cell ${status}`);
    cell.title = `${fmtLong(frame.at)} — ${details.length ? details.join("; ") : "all five feeds captured"}`;
    track.append(cell);
  });
  track.onclick = (event) => {
    const rect = track.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const last = state.data.frames.length - 1;
    stopPlayback();
    setIndex(Math.min(last, Math.floor(ratio * state.data.frames.length)));
  };
  renderAxis("coverage-axis", state.data.frames, fmtShort);
}

function renderStations() {
  const select = $("station-select");
  select.replaceChildren();
  for (const station of state.data.stations) {
    const option = node("option", null, station.name);
    option.value = station.name;
    select.append(option);
  }
}

function renderEpisodes() {
  const list = $("episodes");
  list.replaceChildren();
  const count = state.data.episodes.length;
  const meta = state.data.meta;
  $("findings-meta").textContent = count
    ? `${count} conflict window${count === 1 ? "" : "s"} · ${meta.missing_snapshots} snapshot${meta.missing_snapshots === 1 ? "" : "s"} with a missing feed`
    : "No conflicts found";

  if (!count) {
    list.append(node("p", "empty", "No conflicting step-free notices flagged in this archive."));
    return;
  }

  state.data.episodes.forEach((episode, index) => {
    const card = node("article", "episode");
    const head = node("div", "episode-head");
    head.append(node("h3", null, `${episode.replay_station || "Station"}: ${episode.places.join(", ")}`));
    head.append(node("span", "episode-number", String(index + 1).padStart(2, "0")));
    card.append(head);

    const sampleText = episode.samples === 1
      ? "1 observed sample"
      : `${episode.samples} consecutive samples`;
    const windowText = episode.first_observed === episode.last_observed
      ? `${fmtShort(episode.first_observed)} UTC`
      : `${fmtShort(episode.first_observed)} → ${fmtShort(episode.last_observed)} UTC`;
    const stats = `${sampleText} · ${windowText} · ${episode.incomplete_samples} incomplete`;
    card.append(node("p", "episode-stats", stats));
    for (const notice of episode.notices) {
      card.append(node("blockquote", null, notice));
    }
    card.append(node("p", "notice-meta", `Labels: ${episode.stations.join(" · ")}`));

    const canReplay = episode.from_index !== null
      && episode.from_index !== undefined
      && state.data.stations.some((item) => item.name === episode.replay_station);
    if (canReplay) {
      const open = node("button", "episode-open", "Replay this window");
      open.type = "button";
      open.addEventListener("click", () => {
        const station = state.data.stations.find((item) => item.name === episode.replay_station);
        if (!station) return;
        stopPlayback();
        state.station = station;
        $("station-select").value = station.name;
        renderTimeline();
        setIndex(episode.from_index);
        $("replay-title").scrollIntoView({ behavior: "smooth", block: "start" });
      });
      card.append(open);
    } else {
      card.append(node("p", "notice-meta", "Outside rolling replay window — inspect via CLI."));
    }
    list.append(card);
  });
}

function renderTimeline() {
  const timeline = $("timeline");
  timeline.replaceChildren();
  const total = state.data.frames.length;
  if (!total || !state.station) return;
  const conflictEpisodes = state.station.conflict_ids
    .map((id) => state.data.episodes[id])
    .filter((ep) => ep && ep.from_index !== null && ep.to_index !== null);

  for (const event of state.station.events) {
    const block = node("button", "tl-event");
    block.type = "button";
    block.style.left = `${(event.from / total) * 100}%`;
    block.style.width = `${((event.to - event.from + 1) / total) * 100}%`;
    block.classList.toggle("has-notice", event.notices.length > 0);
    block.classList.toggle("is-incomplete", event.missing.length > 0 || event.failed.length > 0);
    block.classList.toggle("has-gap", event.gap_before === true);
    block.classList.toggle(
      "is-conflict",
      conflictEpisodes.some((episode) => event.from <= episode.to_index && event.to >= episode.from_index),
    );
    const uniqueNotices = new Set(event.notices.map((notice) => notice[2])).size;
    const stateLabel = uniqueNotices
      ? `${uniqueNotices} active notice${uniqueNotices === 1 ? "" : "s"}`
      : "no active notices";
    const gapLabel = event.gap_before ? " · gap before" : "";
    block.title = `${fmtShort(state.data.frames[event.from].at)} – ${fmtShort(state.data.frames[event.to].at)} · ${stateLabel} · ${event.samples} sample${event.samples === 1 ? "" : "s"}${gapLabel}`;
    block.setAttribute("aria-label", block.title);
    block.addEventListener("click", () => {
      stopPlayback();
      setIndex(event.from);
    });
    timeline.append(block);
  }

  const marker = node("div", "tl-marker");
  marker.id = "tl-marker";
  timeline.append(marker);
  renderAxis("timeline-labels", state.data.frames, fmtDay);
}

function renderFeeds(frame) {
  const box = $("feed-status");
  box.replaceChildren();
  for (const mode of state.data.meta.modes) {
    let status = "ok";
    if (frame.failed.includes(mode)) status = "failed";
    else if (frame.missing.includes(mode)) status = "missing";
    const chip = node("span", `feed feed-${status}`, modeName(mode));
    chip.title = status === "ok"
      ? `${modeName(mode)} captured`
      : `${modeName(mode)} ${status} in this snapshot`;
    box.append(chip);
  }
  if (frame.lifts || frame.failed.includes("lifts")) {
    const liftStatus = frame.failed.includes("lifts") ? "failed" : "ok";
    const chip = node("span", `feed feed-${liftStatus}`, "Lifts");
    chip.title = liftStatus === "ok"
      ? "Structured Disruptions/Lifts feed captured"
      : "Structured Disruptions/Lifts feed failed in this snapshot";
    box.append(chip);
  }
  const notes = [];
  if (frame.missing.length) notes.push(`missing: ${frame.missing.map(modeName).join(", ")}`);
  if (frame.failed.length) notes.push(`failed: ${frame.failed.map(modeName).join(", ")}`);
  if (frame.gap_before) notes.push("gap >20 min before this capture");
  const okText = frame.lifts ? "all five feeds + lifts captured" : "all five feeds captured";
  box.append(node("span", "feed-note", notes.length ? notes.join(" · ") : okText));
}

function eventAt(station, index) {
  return station.events.find((event) => event.from <= index && index <= event.to) || null;
}

function renderNotices(event) {
  const box = $("notices");
  box.replaceChildren();
  if (!event || !event.notices.length) {
    box.append(node("p", "empty", "No active notices on this station label at this snapshot."));
    return;
  }

  const groups = new Map();
  for (const [mode, label, textId] of event.notices) {
    if (!groups.has(textId)) {
      groups.set(textId, { modes: new Set(), labels: new Set() });
    }
    const group = groups.get(textId);
    group.modes.add(mode);
    group.labels.add(label);
  }

  for (const [textId, group] of groups) {
    const card = node("article", "notice");
    card.append(node("p", "notice-body", state.data.texts[textId]));
    const modes = [...group.modes].sort().map(modeName).join(" · ");
    const labels = [...group.labels].sort().join(" · ");
    card.append(node("p", "notice-meta", `${modes} — ${labels}`));
    box.append(card);
  }
}

function renderConflict(index) {
  const box = $("conflict-box");
  box.replaceChildren();
  box.hidden = true;

  for (const id of state.station.conflict_ids) {
    const episode = state.data.episodes[id];
    if (!episode || episode.from_index === null || episode.to_index === null) continue;
    if (index < episode.from_index || index > episode.to_index) continue;
    box.hidden = false;
    box.append(node("p", "eyebrow", "Conflict window"));
    box.append(node("h3", null, `Step-free notices disagree at ${episode.places.join(", ")}`));
    const sampleText = episode.samples === 1
      ? "1 observed sample"
      : `${episode.samples} consecutive samples`;
    const windowText = episode.first_observed === episode.last_observed
      ? `${fmtShort(episode.first_observed)} UTC`
      : `${fmtShort(episode.first_observed)} – ${fmtShort(episode.last_observed)} UTC`;
    const stats = `${sampleText} · ${windowText} · ${episode.incomplete_samples} incomplete`;
    box.append(node("p", "conflict-meta", stats));
    for (const notice of episode.notices) {
      box.append(node("blockquote", "conflict-quote", notice));
    }
    box.append(node("p", "notice-meta", `Labels: ${episode.stations.join(" · ")}`));
    box.append(node("p", "conflict-note", "Regex lead from the captured feeds, not travel advice."));
    break;
  }
}

function update() {
  const frames = state.data.frames;
  const frame = frames[state.index];
  if (!frame || !state.station) return;
  $("time-label").textContent = `${fmtShort(frame.at)} UTC · ${state.index + 1}/${frames.length}`;
  $("state-heading").textContent = `${state.station.name} — ${fmtLong(frame.at)}`;
  renderFeeds(frame);
  renderNotices(eventAt(state.station, state.index));
  renderConflict(state.index);
  const marker = $("tl-marker");
  if (marker) {
    marker.style.left = `${((state.index + 0.5) / frames.length) * 100}%`;
  }
}

function togglePlayback() {
  if (state.timer !== null) {
    stopPlayback();
    return;
  }
  if (state.index === state.data.frames.length - 1) {
    setIndex(0);
  }
  $("play-btn").textContent = "Pause";
  state.timer = window.setInterval(() => {
    if (state.index >= state.data.frames.length - 1) {
      stopPlayback();
      return;
    }
    setIndex(state.index + 1);
  }, 450);
}

function selectDataset(key, options = {}) {
  const dataset = state.datasets[key];
  if (!dataset || !dataset.frames.length) return;
  stopPlayback();
  state.activeKey = key;
  state.data = dataset;

  const meta = dataset.meta;
  const isLive = key === "live";
  $("coverage-title").textContent = isLive
    ? "Live scheduled archive"
    : "Captured archive (Dec 15–18 fixture)";
  $("replay-meta").textContent = isLive
    ? "Live captures from the data branch · irregular GitHub Actions cron cadence"
    : "Filtered from the same snapshots as the CLI";

  if (isLive) {
    const windowSummary = meta.snapshots > meta.replay_snapshots
      ? `latest ${meta.replay_snapshots} of ${meta.snapshots} snapshots`
      : `${meta.snapshots} snapshots`;
    $("meta-line").textContent =
      `${windowSummary} · ${fmtShort(meta.replay_first || meta.first)} → ${fmtShort(meta.replay_last || meta.last)} UTC · ${meta.complete_snapshots}/${meta.snapshots} complete · ${meta.gap_count} gaps`;
  } else {
    $("meta-line").textContent =
      `${meta.snapshots} snapshots · ${fmtShort(meta.first)} → ${fmtShort(meta.last)} UTC · ${meta.missing_snapshots} incomplete`;
  }

  $("coverage").setAttribute(
    "aria-label",
    `Archive snapshot coverage: ${dataset.frames.length} snapshots from ${fmtLong(dataset.frames[0].at)} to ${fmtLong(dataset.frames[dataset.frames.length - 1].at)}; ${meta.missing_snapshots} with a missing or failed feed`,
  );

  $("time-slider").max = String(dataset.frames.length - 1);
  renderTabs();
  renderLiveSummary();
  renderCoverage();
  renderStations();
  renderEpisodes();

  let targetStation = null;
  let targetIndex = 0;

  if (options.stationName) {
    targetStation = dataset.stations.find((item) => item.name === options.stationName) || null;
  }
  if (isLive) {
    const latestConflict = latestReplayableEpisode(dataset);
    if (!targetStation) {
      targetStation = (latestConflict
        && dataset.stations.find((item) => item.name === latestConflict.replay_station))
        || dataset.stations.find((item) => item.name === "Liverpool Street")
        || dataset.stations[0];
    }
    targetIndex = options.index !== undefined
      ? options.index
      : (latestConflict ? latestConflict.from_index : dataset.frames.length - 1);
  } else {
    if (!targetStation) {
      targetStation = dataset.stations.find((item) => item.name === "Liverpool Street")
        || dataset.stations[0];
    }
    targetIndex = options.index !== undefined
      ? options.index
      : Math.min(94, dataset.frames.length - 1);
  }

  state.station = targetStation;
  $("station-select").value = state.station.name;
  state.index = Math.max(0, Math.min(dataset.frames.length - 1, targetIndex));
  $("time-slider").value = String(state.index);
  renderTimeline();
  update();

  if (options.updateHash !== false && window.history && window.history.replaceState) {
    const hash = isLive ? "#live" : "";
    if (window.location.hash !== hash) {
      window.history.replaceState(null, "", hash || window.location.pathname + window.location.search);
    }
  }
}

function wireControls() {
  $("tab-fixture").addEventListener("click", () => selectDataset("fixture"));
  $("tab-live").addEventListener("click", () => selectDataset("live"));
  $("station-select").addEventListener("change", (event) => {
    const station = state.data.stations.find((item) => item.name === event.target.value);
    if (!station) return;
    stopPlayback();
    state.station = station;
    renderTimeline();
    update();
  });
  $("time-slider").addEventListener("input", (event) => {
    stopPlayback();
    setIndex(Number(event.target.value));
  });
  $("prev-btn").addEventListener("click", () => {
    stopPlayback();
    setIndex(state.index - 1);
  });
  $("next-btn").addEventListener("click", () => {
    stopPlayback();
    setIndex(state.index + 1);
  });
  $("play-btn").addEventListener("click", togglePlayback);
}

async function boot() {
  const [fixtureResponse, liveResponse] = await Promise.all([
    fetch("./data.json"),
    fetch("./live.json").catch(() => null),
  ]);
  if (!fixtureResponse.ok) throw new Error(`data.json: HTTP ${fixtureResponse.status}`);
  state.datasets.fixture = await fixtureResponse.json();
  if (liveResponse && liveResponse.ok) {
    state.datasets.live = hydrateDataset(await liveResponse.json());
  }

  wireControls();
  const initialKey = window.location.hash === "#live"
    && state.datasets.live
    && state.datasets.live.frames.length
    ? "live"
    : "fixture";
  selectDataset(initialKey, { updateHash: false });
}

boot().catch((error) => {
  console.error(error);
  $("meta-line").textContent = "Could not load docs/data.json";
  $("notices").replaceChildren(node("p", "empty", "Serve this folder over HTTP, or open the hosted page on GitHub Pages."));
});
