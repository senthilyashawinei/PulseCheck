(function () {
  const STORAGE_KEY = 'pulsecheck_host_session';
  const POLL_INTERVAL_MS = 2000;

  const sessionCodeEl = document.getElementById('session-code');
  const attendeeLinkEl = document.getElementById('attendee-link');
  const copyLinkBtn = document.getElementById('copy-link-btn');
  const newSessionBtn = document.getElementById('new-session-btn');
  const speakerErrorEl = document.getElementById('speaker-error');

  const meterPercentEl = document.getElementById('meter-percent');
  const meterFillEl = document.getElementById('meter-fill');
  const meterProgressEl = document.getElementById('meter-progressbar');
  const meterWindowLabelEl = document.getElementById('meter-window-label');
  const statLostEl = document.getElementById('stat-lost');
  const statGotItEl = document.getElementById('stat-gotit');
  const statTotalEl = document.getElementById('stat-total');
  const meterEmptyEl = document.getElementById('meter-empty');

  const pollForm = document.getElementById('poll-form');
  const pollQuestionInput = document.getElementById('poll-question');
  const pollOptionsList = document.getElementById('poll-options-list');
  const addOptionBtn = document.getElementById('add-option-btn');
  const pollFormError = document.getElementById('poll-form-error');
  const pollFormStatus = document.getElementById('poll-form-status');
  const pollResultsCard = document.getElementById('poll-results-card');
  const activePollQuestion = document.getElementById('active-poll-question');
  const activePollTotal = document.getElementById('active-poll-total');
  const activePollBars = document.getElementById('active-poll-bars');

  let currentSession = null;
  let pollTimer = null;

  function showGlobalError(message) {
    speakerErrorEl.textContent = message;
    speakerErrorEl.classList.remove('hidden');
  }

  function clearGlobalError() {
    speakerErrorEl.classList.add('hidden');
  }

  function setSessionUI(session) {
    currentSession = session;
    sessionCodeEl.textContent = session.code;
    const relativeUrl = '/attendee.html?code=' + encodeURIComponent(session.code);
    const fullUrl = window.location.origin + relativeUrl;
    attendeeLinkEl.href = relativeUrl;
    attendeeLinkEl.textContent = fullUrl;
  }

  async function createNewSession() {
    clearGlobalError();
    const res = await fetch('/api/sessions', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Unable to create session.');
    }
    const session = { code: data.code, hostToken: data.hostToken };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    setSessionUI(session);
    pollResultsCard.classList.add('hidden');
    await refreshDashboard();
  }

  async function initSession() {
    try {
      const savedRaw = localStorage.getItem(STORAGE_KEY);
      if (savedRaw) {
        const saved = JSON.parse(savedRaw);
        if (saved && saved.code && saved.hostToken) {
          const checkRes = await fetch('/api/sessions/' + encodeURIComponent(saved.code));
          if (checkRes.ok) {
            setSessionUI(saved);
            await refreshDashboard();
            return;
          }
        }
      }
      await createNewSession();
    } catch (err) {
      showGlobalError(err.message || 'Could not initialize session.');
    }
  }

  function renderMeter(data) {
    const levelClass = 'level-' + (data.level || 'green');
    meterPercentEl.textContent = data.lostPercent + '%';
    meterPercentEl.className = 'meter-percent ' + levelClass;

    meterFillEl.style.width = data.lostPercent + '%';
    meterFillEl.className = 'meter-fill ' + levelClass;
    meterProgressEl.setAttribute('aria-valuenow', String(data.lostPercent));

    statLostEl.textContent = String(data.lost);
    statGotItEl.textContent = String(data.gotIt);
    statTotalEl.textContent = String(data.total);

    if (data.windowSeconds) {
      const mins = Math.round(data.windowSeconds / 60);
      meterWindowLabelEl.textContent =
        data.windowSeconds >= 60
          ? `Rolling last ${mins} minute${mins === 1 ? '' : 's'} (1 tap per attendee)`
          : `Rolling last ${data.windowSeconds} seconds (1 tap per attendee)`;
    }

    if (data.total === 0) {
      meterEmptyEl.classList.remove('hidden');
    } else {
      meterEmptyEl.classList.add('hidden');
    }
  }

  function renderPollResults(poll) {
    if (!poll) {
      pollResultsCard.classList.add('hidden');
      return;
    }
    pollResultsCard.classList.remove('hidden');
    // Use textContent so user-entered poll strings are safely escaped
    activePollQuestion.textContent = poll.question;
    activePollTotal.textContent = poll.total === 1 ? '1 vote' : `${poll.total} votes`;

    activePollBars.innerHTML = '';
    poll.options.forEach((optionText, index) => {
      const count = poll.counts[index] || 0;
      const pct = poll.total ? Math.round((count / poll.total) * 100) : 0;

      const item = document.createElement('div');
      item.className = 'poll-bar-item';

      const labelRow = document.createElement('div');
      labelRow.className = 'poll-bar-label';

      const optSpan = document.createElement('span');
      optSpan.textContent = optionText;

      const countSpan = document.createElement('span');
      countSpan.className = 'muted';
      countSpan.textContent = `${count} (${pct}%)`;

      labelRow.appendChild(optSpan);
      labelRow.appendChild(countSpan);

      const track = document.createElement('div');
      track.className = 'poll-bar-track';

      const fill = document.createElement('div');
      fill.className = 'poll-bar-fill';
      fill.style.width = pct + '%';

      track.appendChild(fill);
      item.appendChild(labelRow);
      item.appendChild(track);
      activePollBars.appendChild(item);
    });
  }

  async function refreshDashboard() {
    if (!currentSession) return;
    try {
      const [meterRes, pollRes] = await Promise.all([
        fetch('/api/sessions/' + encodeURIComponent(currentSession.code) + '/meter'),
        fetch('/api/sessions/' + encodeURIComponent(currentSession.code) + '/polls/active')
      ]);

      if (meterRes.status === 404) {
        await createNewSession();
        return;
      }

      if (meterRes.ok) {
        renderMeter(await meterRes.json());
      }
      if (pollRes.ok) {
        const pollData = await pollRes.json();
        renderPollResults(pollData.poll);
      }
      clearGlobalError();
    } catch (_err) {
      showGlobalError('Connection lost. Retrying every 2 seconds...');
    }
  }

  // Poll builder option rows (2 to 6)
  function addOptionInput(initialValue) {
    const count = pollOptionsList.children.length;
    if (count >= 6) return;

    const row = document.createElement('div');
    row.className = 'poll-option-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 120;
    input.placeholder = `Option ${count + 1}`;
    input.value = initialValue || '';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-secondary btn-sm';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      if (pollOptionsList.children.length <= 2) return;
      row.remove();
      updateOptionButtons();
    });

    row.appendChild(input);
    row.appendChild(removeBtn);
    pollOptionsList.appendChild(row);
    updateOptionButtons();
  }

  function updateOptionButtons() {
    const rows = Array.from(pollOptionsList.children);
    addOptionBtn.disabled = rows.length >= 6;
    rows.forEach((row, idx) => {
      const input = row.querySelector('input');
      const btn = row.querySelector('button');
      input.placeholder = `Option ${idx + 1}`;
      btn.disabled = rows.length <= 2;
    });
  }

  addOptionBtn.addEventListener('click', () => addOptionInput(''));

  pollForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    pollFormError.classList.add('hidden');
    pollFormStatus.classList.add('hidden');

    if (!currentSession) return;

    const question = pollQuestionInput.value.trim();
    const options = Array.from(pollOptionsList.querySelectorAll('input'))
      .map((el) => el.value.trim())
      .filter((val) => val.length > 0);

    if (!question) {
      pollFormError.textContent = 'Please enter a poll question.';
      pollFormError.classList.remove('hidden');
      return;
    }
    if (options.length < 2 || options.length > 6) {
      pollFormError.textContent = 'Please fill in 2 to 6 non-empty options.';
      pollFormError.classList.remove('hidden');
      return;
    }

    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(currentSession.code) + '/polls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-host-token': currentSession.hostToken
        },
        body: JSON.stringify({ question, options })
      });
      const data = await res.json();
      if (!res.ok) {
        pollFormError.textContent = data.error || 'Failed to launch poll.';
        pollFormError.classList.remove('hidden');
        return;
      }

      pollFormStatus.textContent = 'Poll launched! Attendees can vote now.';
      pollFormStatus.classList.remove('hidden');
      renderPollResults(data);
    } catch (_err) {
      pollFormError.textContent = 'Network error while creating poll. Please try again.';
      pollFormError.classList.remove('hidden');
    }
  });

  copyLinkBtn.addEventListener('click', async () => {
    if (!currentSession) return;
    const url = window.location.origin + '/attendee.html?code=' + encodeURIComponent(currentSession.code);
    try {
      await navigator.clipboard.writeText(url);
      copyLinkBtn.textContent = 'Copied!';
      setTimeout(() => {
        copyLinkBtn.textContent = 'Copy Link';
      }, 1500);
    } catch (_err) {
      copyLinkBtn.textContent = 'Copy failed';
    }
  });

  newSessionBtn.addEventListener('click', async () => {
    try {
      await createNewSession();
    } catch (err) {
      showGlobalError(err.message || 'Could not start a new session.');
    }
  });

  // Initialize default 2 option inputs and start polling every 2s
  addOptionInput('');
  addOptionInput('');
  initSession().then(() => {
    pollTimer = setInterval(refreshDashboard, POLL_INTERVAL_MS);
  });
})();
