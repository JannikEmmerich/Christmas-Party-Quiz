// Quiz management: list of quizzes, question editor, image upload, reorder,
// duplicate, import/export (JSON). Talks to the REST API under /api/admin.

import { api, confirmDialog, fill, h, icon, openDialog, toast } from './common.js';

const TYPE_LABEL = { multiple_choice: 'Multiple choice', open: 'Open question', feud: 'Family Feud' };
const LETTERS = 'ABCDEFGH';
const LIMITS = { mcMin: 2, mcMax: 6, feudMin: 3, feudMax: 8 };

export function createQuizEditor(root, { getSession, onQuizzesChanged }) {
  let quizzes = [];
  let current = null; // the quiz being edited (with questions)

  async function loadList() {
    quizzes = await api('GET', '/api/admin/quizzes');
    onQuizzesChanged?.(quizzes);
  }

  async function refresh() {
    try {
      await loadList();
      if (current) {
        try {
          current = await api('GET', `/api/admin/quizzes/${current.id}`);
        } catch {
          current = null;
        }
      }
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function openQuiz(id) {
    try {
      current = await api('GET', `/api/admin/quizzes/${id}`);
      render();
      window.scrollTo(0, 0);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function render() {
    fill(root, current ? quizDetail() : quizList());
  }

  // ---- Quiz list --------------------------------------------------------------------------

  function quizList() {
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', class: 'visually-hidden', onchange: (e) => importFile(e.target) });
    return h('div', { class: 'editor' },
      h('div', { class: 'toolbar' },
        h('h2', {}, 'Quizzes'),
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn btn-primary', onclick: newQuiz }, '+ New quiz'),
          h('label', { class: 'btn', title: 'Import a quiz from a JSON file' }, 'Import JSON…', fileInput),
          h('button', { type: 'button', class: 'btn', onclick: importSample }, icon('tree'), 'Add Christmas sample'),
        ),
      ),
      quizzes.length
        ? h('div', { class: 'quiz-grid' }, quizzes.map(quizCard))
        : h('div', { class: 'card empty-state' },
            h('p', {}, 'No quizzes yet.'),
            h('p', { class: 'muted' }, 'Create one, import a JSON file, or start with the Christmas sample quiz (3 questions of each type).'),
          ),
    );
  }

  function quizCard(q) {
    return h('div', { class: 'card quiz-card' },
      h('h3', {}, q.title),
      q.description ? h('p', { class: 'muted desc' }, q.description) : null,
      h('div', { class: 'counts' },
        `${q.questionCount} question${q.questionCount === 1 ? '' : 's'}`,
        q.questionCount ? ` · ${q.counts.multiple_choice} multiple choice · ${q.counts.open} open · ${q.counts.feud} Feud` : '',
      ),
      h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn-primary btn-small', onclick: () => openQuiz(q.id) }, 'Edit'),
        h('a', { class: 'btn btn-small', href: `/api/admin/quizzes/${q.id}/export`, download: '' }, 'Export JSON'),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => deleteQuiz(q) }, 'Delete'),
      ),
    );
  }

  async function newQuiz() {
    const title = h('input', { type: 'text', maxlength: 120, required: true, placeholder: 'e.g. Christmas Party 2026' });
    const description = h('textarea', { rows: 2, maxlength: 1000 });
    await openDialog({
      title: 'New quiz',
      body: h('div', {}, h('label', {}, 'Title', title), h('label', {}, 'Description (optional)', description)),
      buttons: [
        { label: 'Cancel', class: 'btn-ghost', value: null },
        { label: 'Create', class: 'btn-primary', value: true },
      ],
      onSubmit: async () => {
        const quiz = await api('POST', '/api/admin/quizzes', { title: title.value, description: description.value });
        await loadList();
        current = quiz;
        render();
      },
    });
  }

  async function deleteQuiz(q) {
    if (!(await confirmDialog(`Delete the quiz "${q.title}" with all its questions? Past games stay in the history.`, { okLabel: 'Delete', danger: true }))) return;
    try {
      await api('DELETE', `/api/admin/quizzes/${q.id}`);
      if (current?.id === q.id) current = null;
      toast('Quiz deleted.', 'success');
      await refresh();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function importFile(input) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const { id } = await api('POST', '/api/admin/quizzes/import', data);
      toast('Quiz imported.', 'success');
      await loadList();
      await openQuiz(id);
    } catch (err) {
      toast(err instanceof SyntaxError ? 'This file is not valid JSON.' : err.message, 'error', 6000);
    }
  }

  async function importSample() {
    try {
      const { id } = await api('POST', '/api/admin/quizzes/import-sample');
      toast('The Christmas sample quiz was added.', 'success');
      await loadList();
      await openQuiz(id);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---- One quiz ----------------------------------------------------------------------------

  function quizDetail() {
    const q = current;
    const title = h('input', { type: 'text', maxlength: 120, value: q.title });
    const description = h('textarea', { rows: 2, maxlength: 1000 });
    description.value = q.description;
    const saveMeta = async () => {
      try {
        const updated = await api('PUT', `/api/admin/quizzes/${q.id}`, { title: title.value, description: description.value });
        current = updated;
        toast('Quiz details saved.', 'success');
        await loadList();
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    return h('div', { class: 'editor' },
      h('div', { class: 'toolbar' },
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { current = null; refresh(); } }, '← All quizzes'),
        h('div', { class: 'btn-row' },
          h('a', { class: 'btn btn-small', href: `/api/admin/quizzes/${q.id}/export`, download: '' }, 'Export JSON'),
          h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => deleteQuiz(q) }, 'Delete quiz'),
        ),
      ),
      h('div', { class: 'card' },
        h('label', {}, 'Quiz title', title),
        h('label', {}, 'Description (optional)', description),
        h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: saveMeta }, 'Save details')),
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-title' }, `Questions (${q.questions.length})`),
        q.questions.length
          ? h('ol', { class: 'question-list' }, q.questions.map(questionRow))
          : h('p', { class: 'muted' }, 'No questions yet - add the first one.'),
        h('div', { class: 'btn-row' },
          ['multiple_choice', 'open', 'feud'].map((type) =>
            h('button', { type: 'button', class: 'btn', onclick: () => editQuestion(null, type) }, `+ ${TYPE_LABEL[type]}`),
          ),
        ),
      ),
    );
  }

  function answerSummary(x) {
    if (x.type === 'multiple_choice') {
      const i = x.options.findIndex((o) => o.isCorrect);
      return `✓ ${LETTERS[i]}: ${x.options[i]?.text ?? '?'}`;
    }
    if (x.type === 'open') return `Answer: ${x.answer}`;
    return x.options.map((o) => `${o.text} (${o.points})`).join(' · ');
  }

  function questionRow(x, i) {
    const last = current.questions.length - 1;
    return h('li', { class: 'question-row' },
      h('div', { class: 'qr-num' }, String(i + 1)),
      x.imageUrl ? h('img', { class: 'qr-thumb', src: x.imageUrl, alt: '' }) : h('span'),
      h('div', { class: 'qr-main' },
        h('div', { class: 'qr-meta' },
          h('span', { class: `type-badge t-${x.type}` }, TYPE_LABEL[x.type]),
          h('span', { class: 'muted' }, x.type === 'feud' ? `${x.options.length} answers` : `${x.points} pts`),
        ),
        h('div', { class: 'qr-text' }, x.text),
        h('div', { class: 'qr-answer muted' }, answerSummary(x)),
      ),
      h('div', { class: 'qr-actions' },
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', title: 'Move up', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(i, -1) }, '↑'),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', title: 'Move down', 'aria-label': 'Move down', disabled: i === last, onclick: () => move(i, 1) }, '↓'),
        h('button', { type: 'button', class: 'btn btn-small', onclick: () => editQuestion(x) }, 'Edit'),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => duplicateQuestion(x) }, 'Duplicate'),
        h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => deleteQuestion(x) }, 'Delete'),
      ),
    );
  }

  async function move(index, delta) {
    const ids = current.questions.map((x) => x.id);
    const target = index + delta;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    // Optimistic: reorder locally right away, then save.
    const byId = new Map(current.questions.map((x) => [x.id, x]));
    current = { ...current, questions: ids.map((id) => byId.get(id)) };
    render();
    try {
      await api('PUT', `/api/admin/quizzes/${current.id}/order`, { ids });
    } catch (err) {
      toast(err.message, 'error');
      await refresh();
    }
  }

  async function duplicateQuestion(x) {
    try {
      await api('POST', `/api/admin/questions/${x.id}/duplicate`);
      toast('Question duplicated.', 'success');
      await refresh();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function deleteQuestion(x) {
    if (!(await confirmDialog(`Delete this question?\n\n"${x.text}"`, { okLabel: 'Delete', danger: true }))) return;
    try {
      await api('DELETE', `/api/admin/questions/${x.id}`);
      toast('Question deleted.', 'success');
      await refresh();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function editQuestion(existing, type) {
    const form = questionForm(existing ?? { type, text: '', points: 10, answer: '', imageId: null, imageUrl: null, options: [] }, getSession());
    await openDialog({
      title: existing ? 'Edit question' : `New question`,
      wide: true,
      body: form.el,
      buttons: [
        { label: 'Cancel', class: 'btn-ghost', value: null },
        { label: 'Save question', class: 'btn-primary', value: true },
      ],
      onSubmit: async () => {
        const payload = form.read();
        if (existing) await api('PUT', `/api/admin/questions/${existing.id}`, payload);
        else await api('POST', `/api/admin/quizzes/${current.id}/questions`, payload);
        toast('Question saved.', 'success');
        await refresh();
      },
    });
  }

  return { refresh };
}

// ---- Question form (inside the dialog) ------------------------------------------------------------

function questionForm(draft, session) {
  let type = draft.type;
  let imageId = draft.imageId ?? null;

  // Type-specific data survives switching the type back and forth.
  // New questions start with 4 empty options / 5 empty Feud answers.
  const mcOptions =
    draft.type === 'multiple_choice' && draft.options.length
      ? draft.options.map((o) => ({ text: o.text, correct: o.isCorrect }))
      : [{ text: '', correct: true }, { text: '', correct: false }, { text: '', correct: false }, { text: '', correct: false }];
  const feudAnswers =
    draft.type === 'feud' && draft.options.length
      ? draft.options.map((o) => ({ text: o.text, points: String(o.points) }))
      : Array.from({ length: 5 }, () => ({ text: '', points: '' }));

  const text = h('textarea', { rows: 3, maxlength: 500, placeholder: 'The question as it appears on the projector' });
  text.value = draft.text;
  const points = h('input', { type: 'number', min: 0, max: 1000, value: draft.points ?? 10 });
  const pointsField = h('label', {}, 'Points for a correct answer', points);
  const answer = h('input', { type: 'text', maxlength: 300, value: draft.answer ?? '', placeholder: 'Only you see this until you reveal it' });
  const specific = h('div', { class: 'type-specific' });

  // Type switch
  const typeButtons = Object.entries(TYPE_LABEL).map(([value, label]) =>
    h('button', {
      type: 'button',
      class: 'btn btn-small',
      'aria-pressed': String(value === type),
      onclick: () => {
        type = value;
        typeButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.type === type)));
        renderSpecific();
      },
      dataset: { type: value },
    }, label),
  );

  // Image
  const preview = h('img', { class: 'img-preview', alt: '' });
  const imageStatus = h('span', { class: 'muted' });
  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', class: 'visually-hidden', onchange: upload });
  const removeBtn = h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => setImage(null, null) }, 'Remove image');
  const maxMb = Math.round((session?.maxUploadBytes ?? 5 * 1024 * 1024) / 1024 / 1024);

  function setImage(id, url) {
    imageId = id;
    preview.classList.toggle('hidden', !url);
    removeBtn.classList.toggle('hidden', !url);
    if (url) preview.src = url;
    else preview.removeAttribute('src');
  }
  setImage(imageId, draft.imageUrl);

  async function upload() {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    if (file.size > maxMb * 1024 * 1024) {
      imageStatus.textContent = `The image is too large (max ${maxMb} MB).`;
      return;
    }
    imageStatus.textContent = 'Uploading…';
    try {
      const res = await fetch('/api/admin/images', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Upload failed (${res.status}).`);
      setImage(data.id, data.url);
      imageStatus.textContent = '';
    } catch (err) {
      imageStatus.textContent = err.message;
    }
  }

  function renderSpecific() {
    pointsField.classList.toggle('hidden', type === 'feud');
    if (type === 'multiple_choice') {
      const rows = mcOptions.map((o, i) =>
        h('div', { class: 'option-row' },
          h('label', { class: 'correct-pick', title: 'Correct answer' },
            h('input', { type: 'radio', name: 'correct', checked: o.correct, onchange: () => mcOptions.forEach((x, j) => (x.correct = j === i)) }),
            h('span', { class: 'letter' }, LETTERS[i]),
          ),
          h('input', { type: 'text', maxlength: 200, value: o.text, placeholder: `Option ${LETTERS[i]}`, 'aria-label': `Option ${LETTERS[i]}`, oninput: (e) => (o.text = e.target.value) }),
          h('button', {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            'aria-label': `Remove option ${LETTERS[i]}`,
            disabled: mcOptions.length <= LIMITS.mcMin,
            onclick: () => {
              const wasCorrect = o.correct;
              mcOptions.splice(i, 1);
              if (wasCorrect && mcOptions.length) mcOptions[0].correct = true;
              renderSpecific();
            },
          }, '✕'),
        ),
      );
      fill(specific, 
        h('div', { class: 'label' }, 'Answer options - select the correct one'),
        h('div', { class: 'option-rows' }, rows),
        h('div', { class: 'btn-row' },
          h('button', {
            type: 'button',
            class: 'btn btn-small',
            disabled: mcOptions.length >= LIMITS.mcMax,
            onclick: () => {
              mcOptions.push({ text: '', correct: false });
              renderSpecific();
            },
          }, '+ Add option'),
        ),
      );
    } else if (type === 'open') {
      fill(specific, h('label', {}, 'Correct answer', answer));
    } else {
      const total = h('span', { class: 'muted' });
      const updateTotal = () => (total.textContent = `Total: ${feudAnswers.reduce((s, a) => s + (Number(a.points) || 0), 0)} points`);
      const rows = feudAnswers.map((a, i) =>
        h('div', { class: 'option-row feud' },
          h('span', { class: 'letter' }, String(i + 1)),
          h('input', { type: 'text', maxlength: 200, value: a.text, placeholder: `Answer ${i + 1}`, 'aria-label': `Answer ${i + 1}`, oninput: (e) => (a.text = e.target.value) }),
          h('input', { type: 'number', min: 0, max: 1000, value: a.points, placeholder: 'Points', 'aria-label': `Points of answer ${i + 1}`, oninput: (e) => { a.points = e.target.value; updateTotal(); } }),
          h('button', {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            'aria-label': `Remove answer ${i + 1}`,
            disabled: feudAnswers.length <= LIMITS.feudMin,
            onclick: () => {
              feudAnswers.splice(i, 1);
              renderSpecific();
            },
          }, '✕'),
        ),
      );
      updateTotal();
      fill(specific, 
        h('div', { class: 'label' }, 'Survey answers with their points (e.g. how many people said it)'),
        h('div', { class: 'option-rows' }, rows),
        h('div', { class: 'btn-row' },
          h('button', {
            type: 'button',
            class: 'btn btn-small',
            disabled: feudAnswers.length >= LIMITS.feudMax,
            onclick: () => {
              feudAnswers.push({ text: '', points: '' });
              renderSpecific();
            },
          }, '+ Add answer'),
          total,
        ),
        h('p', { class: 'hint' }, 'Answers are sorted from highest to lowest points when you save. The round is worth the sum of the answers revealed on the board.'),
      );
    }
  }
  renderSpecific();

  const el = h('div', { class: 'question-form' },
    h('div', {}, h('div', { class: 'label' }, 'Type'), h('div', { class: 'type-switch' }, typeButtons)),
    h('label', {}, 'Question', text),
    h('div', {},
      h('div', { class: 'label' }, 'Image (optional, PNG/JPEG/GIF/WebP, max ', String(maxMb), ' MB)'),
      h('div', { class: 'image-field' },
        preview,
        h('label', { class: 'btn btn-small' }, 'Choose image…', fileInput),
        removeBtn,
        imageStatus,
      ),
    ),
    pointsField,
    specific,
  );

  return {
    el,
    read() {
      const payload = { type, text: text.value, imageId };
      if (type !== 'feud') payload.points = points.value === '' ? 0 : Number(points.value);
      if (type === 'multiple_choice') payload.options = mcOptions.map((o) => ({ text: o.text, correct: o.correct }));
      if (type === 'open') payload.answer = answer.value;
      if (type === 'feud') {
        payload.answers = feudAnswers
          .filter((a) => a.text.trim() !== '' || a.points !== '')
          .map((a) => ({ text: a.text, points: a.points === '' ? NaN : Number(a.points) }));
      }
      return payload;
    },
  };
}
