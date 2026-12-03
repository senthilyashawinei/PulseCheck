(function () {
  const CLIENT_ID_KEY = 'pulsecheck_client_id';
  const POLL_INTERVAL_MS = 2000;

  const joinScreen = document.getElementById('join-screen');
  const sessionScreen = document.getElementById('session-screen');
  const joinForm = document.getElementById('join-form');
  const joinCodeInput = document.getElementById('join-code-input');
  const joinError = document.getElementById('join-error');
  const changeSessionBtn = document.getElementById('change-session-btn');
  const activeCodeBadge = document.getElementById('active-code-badge');

  const btnLost = document.getElementById('btn-lost');
  const btnGotIt = document.getElementById('btn-gotit');
  const signalFeedback = document.getElementById('signal-feedback');

  const attendeePollCard = document.getElementById('attendee-poll-card');
  const attendeePollQuestion = document.getElementById('attendee-poll-question');
  const attendeePollOptions = document.getElementById('attendee-poll-options');
  const attendeePollStatus = document.getElementById('attendee-poll-status');
  const attendeePollError = document.getElementById('attendee-poll-error');

  let activeCode = '';
  let pollTimer = null;
  let currentPollId = null;
  let feedbackTimeout = null;
  const selectedVotes = {};

  function getClientId() {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        id = window.crypto.randomUUID();
      } else {
        id = 'client-' + Math.random().toString(36).slice(2) + '-' + Date.now();
      }
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  }

  const clientId = getClientId();

  function showJoinError(message) {
    joinError.textContent = message;
    joinError.classList.remove('hidden');
  }

  function enterSession(code) {
    activeCode = code;
    activeCodeBadge.textContent = code;
    joinScreen.classList.add('hidden');
    sessionScreen.classList.remove('hidden');
    changeSessionBtn.classList.remove('hidden');

    const url = new URL(window.location.href);
    url.searchParams.set('code', code);
    window.history.replaceState({}, '', url.toString());

    fetchActivePoll();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(fetchActivePoll, POLL_INTERVAL_MS);
  }

  function leaveSession() {
    activeCode = '';
    currentPollId = null;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    sessionScreen.classList.add('hidden');
    changeSessionBtn.classList.add('hidden');
    attendeePollCard.classList.add('hidden');
    signalFeedback.classList.add('hidden');
    joinScreen.classList.remove('hidden');
  }

  async function validateAndJoin(rawCode) {
    joinError.classList.add('hidden');
    const code = (rawCode || '').trim().toUpperCase();
    if (!code) {
      showJoinError('Please enter a session join code.');
      return;
    }

    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(code));
      const data = await res.json();
      if (!res.ok) {
        showJoinError(data.error || 'Session not found.');
        return;
      }
      enterSession(data.code);
    } catch (_err) {
      showJoinError('Could not connect to the server. Please try again.');
    }
  }

  function showSignalFeedback(text, kind) {
    if (feedbackTimeout) clearTimeout(feedbackTimeout);
    signalFeedback.textContent = text;
    signalFeedback.className = 'feedback-pill ' + kind;
    feedbackTimeout = setTimeout(() => {
      signalFeedback.classList.add('hidden');
    }, 2200);
  }

  async function sendSignal(type) {
    if (!activeCode) return;
    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(activeCode) + '/signals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, type })
      });
      const data = await res.json();
      if (res.status === 429) {
        showSignalFeedback(data.error || 'Wait 2 seconds before tapping again.', 'warn');
        return;
      }
      if (!res.ok) {
        showSignalFeedback(data.error || 'Could not send signal.', 'warn');
        return;
      }
      const label = type === 'lost' ? "I'm lost" : 'Got it';
      showSignalFeedback(`Sent! (${label})`, 'sent');
    } catch (_err) {
      showSignalFeedback('Network error. Please try again.', 'warn');
    }
  }

  function renderActivePoll(poll) {
    if (!poll) {
      attendeePollCard.classList.add('hidden');
      currentPollId = null;
      return;
    }

    attendeePollCard.classList.remove('hidden');
    const isNewPoll = currentPollId !== poll.id;
    currentPollId = poll.id;

    // Safely render question via textContent
    attendeePollQuestion.textContent = poll.question;

    if (isNewPoll) {
      attendeePollStatus.classList.add('hidden');
      attendeePollError.classList.add('hidden');
    }

    const chosenIndex = selectedVotes[poll.id];
    attendeePollOptions.innerHTML = '';

    poll.options.forEach((optionText, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'poll-choice-btn' + (chosenIndex === index ? ' selected' : '');

      const textSpan = document.createElement('span');
      textSpan.textContent = optionText;

      const badgeSpan = document.createElement('span');
      badgeSpan.className = 'muted';
      badgeSpan.textContent = chosenIndex === index ? 'Selected' : '';

      btn.appendChild(textSpan);
      btn.appendChild(badgeSpan);
      btn.addEventListener('click', () => castVote(poll.id, index));
      attendeePollOptions.appendChild(btn);
    });
  }

  async function castVote(pollId, optionIndex) {
    attendeePollError.classList.add('hidden');
    try {
      const res = await fetch('/api/polls/' + encodeURIComponent(pollId) + '/votes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, optionIndex })
      });
      const data = await res.json();
      if (!res.ok) {
        attendeePollError.textContent = data.error || 'Could not submit vote.';
        attendeePollError.classList.remove('hidden');
        return;
      }
      selectedVotes[pollId] = optionIndex;
      attendeePollStatus.textContent = 'Vote recorded! Tap another option to change your vote.';
      attendeePollStatus.classList.remove('hidden');
      renderActivePoll(data);
    } catch (_err) {
      attendeePollError.textContent = 'Network error while submitting vote.';
      attendeePollError.classList.remove('hidden');
    }
  }

  async function fetchActivePoll() {
    if (!activeCode) return;
    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(activeCode) + '/polls/active');
      if (!res.ok) return;
      const data = await res.json();
      renderActivePoll(data.poll);
    } catch (_err) {
      // Ignore transient polling failures
    }
  }

  joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    validateAndJoin(joinCodeInput.value);
  });

  changeSessionBtn.addEventListener('click', leaveSession);
  btnLost.addEventListener('click', () => sendSignal('lost'));
  btnGotIt.addEventListener('click', () => sendSignal('got_it'));

  // Auto-fill and join if ?code=XXXXX is present in URL
  const params = new URLSearchParams(window.location.search);
  const queryCode = params.get('code');
  if (queryCode) {
    joinCodeInput.value = queryCode.trim().toUpperCase();
    validateAndJoin(queryCode);
  }
})();
