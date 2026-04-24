(function () {
  'use strict';

  /* --- Automatic1111 Greasemonkey Polyfills --- */
  const GM_setValue = async (key, val) => {
      try { localStorage.setItem(key, JSON.stringify(val)); } 
      catch (e) { console.warn("[Prompt Tools] Storage limit reached.", e); }
  };
  const GM_getValue = async (key, def = null) => {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } 
      catch (e) { return def; }
  };
  const GM_deleteValue = async (key) => localStorage.removeItem(key);
  
  const GM_xmlhttpRequest = (details) => {
      fetch(details.url, { method: details.method || 'GET' })
          .then(res => { if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`); return res.text(); })
          .then(text => { if(details.onload) details.onload({ responseText: text }); })
          .catch(err => { if(details.onerror) details.onerror(err); });
  };

  /* ---------------------- STORAGE KEYS ---------------------- */
  const LS_KEY = 'nwpw_config_v3';
  const POS_KEY = 'nwpw_panel_pos';
  const FLYOUT_POS_KEY = 'nwpw_flyout_pos';
  const FIRST_RUN_KEY = 'nwpw_first_run_v3.9';
  const LEGACY_KEY_V1 = 'nwpw_config_v1';
  const LEGACY_KEY_V2 = 'nwpw_config_v2';
  const TAG_CACHE_KEY = 'nwpw_tag_data_cache';
  const ALIAS_CACHE_KEY = 'nwpw_alias_data_cache';
  const PROMPT_STORAGE_KEY = 'nwpw_prompt_preset_v1';

  const DEFAULTS = {
    weightStep: 0.1,
    insertUpWeight: 1.1,
    insertDownWeight: 0.9,
    increaseHotkey: { key: 'ArrowUp',   ctrl: true,  alt: false, shift: false },
    decreaseHotkey: { key: 'ArrowDown', ctrl: true,  alt: false, shift: false },
    toggleUIHotkey: { key: ';',         ctrl: true,  alt: false, shift: false }, 
    enableTagSuggester: true, 
    tagSourceUrl: 'https://raw.githubusercontent.com/DEX-1101/NovelAI-Prompt-Tools/refs/heads/main/danbooru2026.csv',
    categoryColors: {
        '0': '#9ca3af', '1': '#60a5fa', '3': '#f87171', '4': '#a78bfa',
    }
  };

  function migrateLegacy() {
    let raw = localStorage.getItem(LEGACY_KEY_V2);
    if(raw) { try { const old = JSON.parse(raw); return { ...DEFAULTS, ...old }; } catch {} }
    raw = localStorage.getItem(LEGACY_KEY_V1);
    if (raw) {
      try {
        const old = JSON.parse(raw);
        return {
          ...DEFAULTS,
          weightStep: old.weightStep ?? DEFAULTS.weightStep,
          insertUpWeight: old.insertUpWeight ?? DEFAULTS.insertUpWeight,
          insertDownWeight: old.insertDownWeight ?? DEFAULTS.insertDownWeight,
          increaseHotkey: { key: old.increaseKey || DEFAULTS.increaseHotkey.key, ctrl: !!old.requireCtrl, alt: !!old.requireAlt, shift: !!old.requireShift },
          decreaseHotkey: { key: old.decreaseKey || DEFAULTS.decreaseKey.key, ctrl: !!old.requireCtrl, alt: !!old.requireAlt, shift: !!old.requireShift },
          toggleUIHotkey: old.toggleUIHotkey || DEFAULTS.toggleUIHotkey,
        };
      } catch {}
    }
    return null;
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
          const loaded = JSON.parse(raw);
          loaded.categoryColors = { ...DEFAULTS.categoryColors, ...(loaded.categoryColors || {}) };
          return { ...DEFAULTS, ...loaded };
      }
      const migrated = migrateLegacy();
      if (migrated) {
        localStorage.setItem(LS_KEY, JSON.stringify(migrated));
        localStorage.removeItem(LEGACY_KEY_V1);
        localStorage.removeItem(LEGACY_KEY_V2);
        return migrated;
      }
      return { ...DEFAULTS };
    } catch { return { ...DEFAULTS }; }
  }
  function saveConfig(cfg) { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); }

  let CONFIG = loadConfig();

  /* ---------------------- PROMPT SAVER CORE ----------------------- */
  
  // A1111 Specific Selectors
  const PROMPT_SELECTORS = {
      base: '#txt2img_prompt textarea',
      uc: '#txt2img_neg_prompt textarea',
  };

  function sleep() {
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function dispatchEvents(element) {
      const inputEvent = new Event('input', { bubbles: true });
      const blurEvent = new Event('blur', { bubbles: true });
      element.dispatchEvent(inputEvent);
      element.dispatchEvent(blurEvent);
  }

  async function savePrompts() {
      console.log('[Prompt Tools] Saving prompts...');
      const promptsToSave = {};
      let fieldsFound = 0;

      for (const key in PROMPT_SELECTORS) {
          const element = document.querySelector(PROMPT_SELECTORS[key]);
          if (element) {
              promptsToSave[key] = element.value !== undefined ? element.value : element.innerText;
              fieldsFound++;
          }
      }

      if (fieldsFound > 0) {
          await GM_setValue(PROMPT_STORAGE_KEY, promptsToSave);
          showToast('Prompts Saved!');
      } else {
          showToast('Error: Could not find any prompt fields.');
      }
  }

  async function restorePrompts() {
      const savedPrompts = await GM_getValue(PROMPT_STORAGE_KEY, null);
      if (!savedPrompts || Object.keys(savedPrompts).length === 0) {
          showToast('No saved prompts found.');
          return;
      }
      showRestorePreview(savedPrompts);
  }

  async function applyPrompts(promptsToRestore) {
      for (const key of Object.keys(PROMPT_SELECTORS)) {
          const element = document.querySelector(PROMPT_SELECTORS[key]);
          if (element) {
              const textToRestore = promptsToRestore[key] || '';
              if (element.value !== undefined) { element.value = textToRestore; } 
              else { element.innerText = textToRestore; }
              dispatchEvents(element);
              await sleep();
          }
      }
      showToast('Prompts Restored!');
  }

  /* ---------------------- TAG SUGGESTER CORE --------------------- */

  let allTags = [];
  let aliasMap = new Map();
  let autocompleteContext = null;
  let isAdjustingWeight = false;
  let invertedIndex = new Map();
  let wordTrie = null;

  class TrieNode { constructor() { this.children = {}; this.words = []; } }

  function buildSearchIndex(tags, aliases) {
      updateStatus('Building search index...', false, true);
      invertedIndex = new Map();
      const tagObjects = new Map(tags.map(t => [t.text, t]));

      for (const tag of tags) {
          const words = tag.text.split('_');
          for (const word of words) {
              if (!invertedIndex.has(word)) invertedIndex.set(word, []);
              invertedIndex.get(word).push(tag);
          }
      }

      for (const [alias, mainTagText] of aliases.entries()) {
          const originalTag = tagObjects.get(mainTagText);
          if (!originalTag) continue;
          const aliasWords = alias.split('_');
          for (const word of aliasWords) {
              if (!invertedIndex.has(word)) invertedIndex.set(word, []);
              invertedIndex.get(word).push(originalTag);
          }
      }

      wordTrie = new TrieNode();
      for (const word of invertedIndex.keys()) {
          let node = wordTrie;
          for (const char of word) {
              if (!node.children[char]) node.children[char] = new TrieNode();
              node = node.children[char];
          }
          node.words.push(word);
      }
      return true;
  }

  function parseCsvLine(line) {
      const regex = /(".*?"|[^",]+)(?=\s*,|\s*$)/g;
      const matches = line.match(regex) || [];
      return matches.map(field => field.replace(/^"|"$/g, '').trim());
  }

  function fetchAndProcessTags(url) {
      if (!url) { updateStatus('Tag source URL is not set.', true); return; }
      updateStatus('Fetching tags from source...', false, true);
      
      GM_xmlhttpRequest({
          method: 'GET',
          url: url,
          onload: function(response) {
              const lines = response.responseText.split('\n');
              const rawTags = [];
              const aliasCandidates = new Map();

              lines.forEach(line => {
                  if (!line) return;
                  const parts = parseCsvLine(line);
                  if (parts.length < 1 || !parts[0]) return;
                  const tag = { text: parts[0], category: parts[1] || '0', count: parseInt(parts[2], 10) || 0, aliases: parts[3] || "" };
                  rawTags.push(tag);
              });

              for (const tag of rawTags) {
                  if (tag.aliases) {
                      const aliases = tag.aliases.split(',').map(a => a.trim().replace(/^\//, ''));
                      aliases.forEach(alias => {
                          if (alias && alias !== tag.text) {
                              const existingCandidate = aliasCandidates.get(alias);
                              if (!existingCandidate || tag.count > existingCandidate.count) {
                                  aliasCandidates.set(alias, { mainTag: tag.text, count: tag.count });
                              }
                          }
                      });
                  }
              }

              allTags = rawTags;
              aliasCandidates.forEach((value, key) => aliasMap.set(key, value.mainTag));

              const mainTagTexts = new Set(allTags.map(t => t.text));
              for (const tagText of mainTagTexts) {
                  if (aliasMap.has(tagText)) aliasMap.delete(tagText);
              }

              GM_setValue(TAG_CACHE_KEY, allTags);
              GM_setValue(ALIAS_CACHE_KEY, Array.from(aliasMap.entries()));
              buildSearchIndex(allTags, aliasMap);
              updateStatus(`Loaded and cached ${allTags.length} tags.`);
          },
          onerror: function(error) {
              updateStatus('Failed to fetch tags. Check URL/console.', true);
          }
      });
  }

  async function loadTags() {
      updateStatus('Loading tags...', false, true);
      try {
          const cachedTags = await GM_getValue(TAG_CACHE_KEY);
          const cachedAliasesArray = await GM_getValue(ALIAS_CACHE_KEY);

          if (cachedTags && cachedAliasesArray) {
              allTags = cachedTags;
              aliasMap = new Map(cachedAliasesArray);
              buildSearchIndex(allTags, aliasMap);
              updateStatus(`Loaded ${allTags.length} tags from cache.`);
              return;
          }
      } catch (e) {
          updateStatus('Cache error. Refetching tags...', true);
          await GM_deleteValue(TAG_CACHE_KEY);
          await GM_deleteValue(ALIAS_CACHE_KEY);
      }
      fetchAndProcessTags(CONFIG.tagSourceUrl);
  }

  const suggestionContainer = document.createElement('div');
  suggestionContainer.id = 'tag-suggestions-container';
  let activeInput = null;
  let currentSuggestions = [];
  let highlightedIndex = -1;
  let debounceTimer;

  function runAutocomplete(textArea) {
      if (!CONFIG.enableTagSuggester || !wordTrie) return;
      const isCE = textArea.isContentEditable;
      const text = isCE ? textArea.textContent : textArea.value;
      const sel = window.getSelection();
      if (isCE && sel.rangeCount === 0) return;

      const [cursorPos, ] = isCE
          ? computeRangeOffsets(textArea, sel.getRangeAt(0))
          : [textArea.selectionStart, textArea.selectionEnd];

      if (text.length === 0) { hideSuggestions(); autocompleteContext = null; return; }

      let searchWord, contextStart, contextEnd;
      const tagInfo = findTagByCaret(text, cursorPos);

      if (tagInfo) {
          searchWord = tagInfo.inner; contextStart = tagInfo.tagStart; contextEnd = tagInfo.tagEnd;
      } else {
          let groupStart = text.lastIndexOf(',', cursorPos - 1) + 1;
          let groupEnd = text.indexOf(',', cursorPos);
          if (groupEnd === -1) groupEnd = text.length;
          while (/\s/.test(text[groupStart])) groupStart++;
          contextStart = groupStart; contextEnd = groupEnd;
          searchWord = text.substring(groupStart, cursorPos).trim();
      }

      const tagword = searchWord.trim();
      if (tagword.length < 2 || (!tagInfo && /^\d+(\.\d*)?$/.test(tagword))) {
          hideSuggestions(); autocompleteContext = null; return;
      }

      autocompleteContext = { start: contextStart, end: contextEnd };
      const suggestions = getSuggestions(tagword);
      currentSuggestions = suggestions;
      if (suggestions.length > 0) showSuggestions(suggestions, textArea, tagword);
      else hideSuggestions();
  }

  function getSuggestions(query) {
      const queryWords = query.toLowerCase().replace(/_/g, ' ').split(/\s+/).filter(w => w);
      if (queryWords.length === 0) return [];

      const tagSets = [];
      for (const word of queryWords) {
          let node = wordTrie;
          for (const char of word) {
              if (!node.children[char]) return [];
              node = node.children[char];
          }

          const matchingWords = [];
          const stack = [node];
          while (stack.length > 0 && matchingWords.length < 100) {
              const currentNode = stack.pop();
              if (currentNode.words.length > 0) matchingWords.push(...currentNode.words);
              for (const child in currentNode.children) stack.push(currentNode.children[child]);
          }

          const currentWordTags = new Set();
          for (const fullWord of matchingWords) {
              const tags = invertedIndex.get(fullWord);
              if (tags) { for (const tag of tags) currentWordTags.add(tag); }
          }
          if (currentWordTags.size === 0) return [];
          tagSets.push(currentWordTags);
      }

      if (tagSets.length === 0) return [];
      tagSets.sort((a, b) => a.size - b.size);
      let intersection = new Set(tagSets[0]);

      for (let i = 1; i < tagSets.length; i++) {
          intersection = new Set([...intersection].filter(tag => tagSets[i].has(tag)));
          if (intersection.size === 0) break;
      }

      const finalSuggestions = Array.from(intersection);
      finalSuggestions.sort((a, b) => b.count - a.count);
      return finalSuggestions.slice(0, 10);
  }

  function formatCount(count) {
      if (count >= 1000000) return `${(count / 1000000).toFixed(1)}m`;
      if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
      return count.toString();
  }

  function showSuggestions(suggestions, inputElement) {
      suggestionContainer.innerHTML = '';
      const flexContainer = document.createElement('div');
      flexContainer.className = 'suggestions-grid';
      suggestions.forEach(suggestion => flexContainer.appendChild(createSuggestionItem(suggestion)));
      suggestionContainer.appendChild(flexContainer);

      const rect = inputElement.getBoundingClientRect();
      suggestionContainer.style.left = `${rect.left + window.scrollX}px`;
      suggestionContainer.style.top = `${rect.bottom + window.scrollY + 5}px`;
      suggestionContainer.style.width = `max-content`;
      suggestionContainer.style.maxWidth = `600px`;
      suggestionContainer.style.display = 'block';
      suggestionContainer.classList.remove('slide-out');
      suggestionContainer.classList.add('slide-in');
  }

  function createSuggestionItem(suggestion) {
      const item = document.createElement('div');
      item.className = 'suggestion-item';
      item.dataset.category = suggestion.category || '0';

      const textContainer = document.createElement('div');
      textContainer.className = 'suggestion-text-container';
      const suggestionText = document.createElement('span');
      suggestionText.textContent = suggestion.text.replace(/_/g, ' ');
      textContainer.appendChild(suggestionText);

      const metaContainer = document.createElement('div');
      metaContainer.className = 'suggestion-meta';
      const countSpan = document.createElement('span');
      countSpan.className = 'suggestion-count';
      countSpan.textContent = formatCount(suggestion.count);

      metaContainer.appendChild(countSpan);
      item.appendChild(textContainer);
      item.appendChild(metaContainer);

      item.onclick = (e) => { e.stopPropagation(); selectSuggestion(suggestion); };
      item.onmouseover = () => {
          const gridItems = Array.from(suggestionContainer.querySelectorAll('.suggestion-item'));
          highlightedIndex = gridItems.indexOf(item);
          updateHighlight();
      };
      return item;
  }

  function hideSuggestions() {
      if (suggestionContainer.style.display === 'none') return;
      suggestionContainer.classList.remove('slide-in');
      suggestionContainer.classList.add('slide-out');
      setTimeout(() => { suggestionContainer.style.display = 'none'; highlightedIndex = -1; }, 200);
  }

  function selectSuggestion(suggestion) {
      if (!activeInput || !autocompleteContext) return;

      const isCE = activeInput.isContentEditable;
      const text = isCE ? activeInput.textContent : activeInput.value;
      const { start, end } = autocompleteContext;
      const textToInsert = suggestion.text.replace(/_/g, ' ');
      const originalChunk = text.substring(start, end);

      let newValue, newCursorPos;
      const tagInfo = findTagByCaret(text, start + 1);

      if (tagInfo && tagInfo.tagStart === start && tagInfo.tagEnd === end) {
          const newTag = formatTag(tagInfo.weight, textToInsert);
          newValue = text.substring(0, start) + newTag + text.substring(end);
          newCursorPos = start + newTag.length;
      } else {
          const beforeText = text.substring(0, start);
          const afterText = text.substring(end);
          const leadingWhitespace = (originalChunk.match(/^\s*/) || [''])[0];
          let trailingText = '';
          if (!afterText.trim().startsWith(',')) trailingText = ', ';
          newValue = beforeText + leadingWhitespace + textToInsert + trailingText + afterText;
          newCursorPos = (beforeText + leadingWhitespace + textToInsert + trailingText).length;
      }

      if (isCE) {
          activeInput.textContent = newValue;
          const range = document.createRange(), sel = window.getSelection();
          if (activeInput.childNodes.length > 0) {
              const textNode = activeInput.childNodes[0];
              const finalCursorPos = Math.min(newCursorPos, textNode.textContent.length);
              range.setStart(textNode, finalCursorPos);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
          }
          activeInput.focus();
      } else {
          activeInput.value = newValue;
          activeInput.selectionStart = activeInput.selectionEnd = newCursorPos;
          activeInput.focus();
      }
      activeInput.dispatchEvent(new Event('input', { bubbles: true }));

      hideSuggestions();
      autocompleteContext = null;
  }

  function updateHighlight() {
      const items = suggestionContainer.querySelectorAll('.suggestion-item');
      items.forEach((item, index) => {
          if (index === highlightedIndex) {
              item.classList.add('highlighted');
              item.scrollIntoView({ block: 'nearest' });
          } else {
              item.classList.remove('highlighted');
          }
      });
  }

  /* ---------------------- WEIGHT WRAPPER CORE -------------- */

  const TAG_RE = /\((.+?):([\d.]+)\)/g;

  function isBoundaryChar(ch) { return /[\s\n\r\t.,;:!?()[\]{}"'`]/.test(ch); }

  function expandToCommaGroup(text, startIndex, endIndex) {
    if (!text) return [startIndex, endIndex];
    let s = startIndex, e = endIndex;
    while (s > 0 && text[s - 1] !== ',') s--;
    while (e < text.length && text[e] !== ',') e++;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    return [s, e];
  }

  function getEditableElement() {
    const a = document.activeElement;
    if (!a) return null;
    if (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type === 'text')) return a;
    if (a.isContentEditable) return a;
    return null;
  }

  function expandToWord(text, index) {
    let s = index, e = index;
    while (s > 0 && !isBoundaryChar(text[s - 1])) s--;
    while (e < text.length && !isBoundaryChar(text[e])) e++;
    return [s, e];
  }

  function findTagByRange(text, start, end) {
    TAG_RE.lastIndex = 0; let m;
    while ((m = TAG_RE.exec(text)) !== null) {
      if (start >= m.index && end <= TAG_RE.lastIndex) return { tagStart: m.index, tagEnd: TAG_RE.lastIndex, inner: m[1], weight: parseFloat(m[2]) };
    }
    return null;
  }

  function findTagByCaret(text, index) {
    TAG_RE.lastIndex = 0; let m;
    while ((m = TAG_RE.exec(text)) !== null) {
      if (index > m.index && index < TAG_RE.lastIndex) return { tagStart: m.index, tagEnd: TAG_RE.lastIndex, inner: m[1], weight: parseFloat(m[2]) };
    }
    return null;
  }

  function formatTag(inner, weight) {
    inner = inner.trim();
    if (inner.startsWith('(') && inner.endsWith(')') && !inner.includes(':')) {
      inner = inner.slice(1, -1).trim();
    }
    return `(${inner}:${weight.toFixed(1)})`;
  }

  function setCaretByOffset(rootEl, offset) {
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, null, false);
    let acc = 0, node = null, nodeOffset = 0;
    while (walker.nextNode()) {
      const t = walker.currentNode, len = t.textContent.length;
      if (acc + len >= offset) { node = t; nodeOffset = offset - acc; break; }
      acc += len;
    }
    if (!node) return;
    const sel = window.getSelection(), range = document.createRange();
    range.setStart(node, nodeOffset); range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
  }

  function computeRangeOffsets(rootEl, range) {
    const pre = range.cloneRange(); pre.selectNodeContents(rootEl); pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const pre2 = range.cloneRange(); pre2.selectNodeContents(rootEl); pre2.setEnd(range.endContainer, range.endOffset);
    const end = pre2.toString().length;
    return [Math.min(start, end), Math.max(start, end)];
  }

  function adjustString(text, selStart, selEnd, increase) {
    let start = selStart, end = selEnd;
    if (start === end) {
      [start, end] = expandToWord(text, start);
      if (start === end) {
        const t = findTagByCaret(text, selStart);
        if (!t) return { newText: text, caret: selStart };
        let newWeight = Math.round((t.weight + (increase ? CONFIG.weightStep : -CONFIG.weightStep)) * 10) / 10;
        if (newWeight <= 0 || newWeight === 1.0) {
          const before = text.slice(0, t.tagStart), after = text.slice(t.tagEnd);
          return { newText: before + t.inner + after, caret: (before + t.inner).length };
        }
        const before = text.slice(0, t.tagStart), after = text.slice(t.tagEnd);
        const updated = formatTag(t.inner, newWeight);
        return { newText: before + updated + after, caret: (before + updated).length };
      }
    }

    const tag = findTagByRange(text, start, end);
    if (tag) {
      let newWeight = Math.round((tag.weight + (increase ? CONFIG.weightStep : -CONFIG.weightStep)) * 10) / 10;
      if (newWeight <= 0 || newWeight === 1.0) {
        const before = text.slice(0, tag.tagStart), after = text.slice(tag.tagEnd);
        return { newText: before + tag.inner + after, caret: (before + tag.inner).length };
      }
      const before = text.slice(0, tag.tagStart), after = text.slice(tag.tagEnd);
      const updated = formatTag(tag.inner, newWeight);
      return { newText: before + updated + after, caret: (before + updated).length };
    }

    const word = text.slice(start, end).trim();
    if (!word) return { newText: text, caret: selStart };
    const before = text.slice(0, start), after = text.slice(end);
    const weight = increase ? CONFIG.insertUpWeight : CONFIG.insertDownWeight;
    const inserted = formatTag(word, weight);
    return { newText: before + inserted + after, caret: (before + inserted).length };
  }

  function adjustInPlain(el, increase) {
    const prevScroll = el.scrollTop;
    const [start, end] = expandToCommaGroup(el.value, el.selectionStart, el.selectionEnd);
    const { newText, caret } = adjustString(el.value, start, end, increase);
    if (newText === el.value) return;
    el.value = newText;
    el.setSelectionRange(caret, caret);
    el.scrollTop = prevScroll;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function adjustInContentEditable(el, increase) {
    const sel = window.getSelection(); if (!sel || sel.rangeCount === 0) return;
    const text = el.innerText || el.textContent || '';
    const [selStart, selEnd] = computeRangeOffsets(el, sel.getRangeAt(0));
    const [start, end] = expandToCommaGroup(text, selStart, selEnd);
    const { newText, caret } = adjustString(text, start, end, increase);
    if (newText === text) return;
    el.innerText = newText;
    setCaretByOffset(el, caret);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function updateWeight(increase) {
    isAdjustingWeight = true; hideSuggestions(); autocompleteContext = null;
    const el = getEditableElement(); if (!el) return;
    if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text')) adjustInPlain(el, increase);
    else if (el.isContentEditable) adjustInContentEditable(el, increase);
    setTimeout(() => { isAdjustingWeight = false; }, 50);
  }

  /* ---------------------- HOTKEYS & EVENT LISTENERS ---------------------- */
  let isCapturing = false;
  function matchesHotkey(e, hk) {
    return e.key === hk.key && !!e.ctrlKey === !!hk.ctrl && !!e.altKey === !!hk.alt && !!e.shiftKey === !!hk.shift;
  }

  document.addEventListener('keydown', function (e) {
    if (isCapturing) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        if (!captureTarget) return;
        const isModifierOnly = (k) => ['Shift', 'Control', 'Alt', 'Meta'].includes(k);
        if (isModifierOnly(e.key)) return;

        const combo = { key: e.key === ' ' ? 'Space' : e.key, ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey };
        if (captureTarget === 'inc') { CONFIG.increaseHotkey = combo; panel.querySelector('#nwpw-inc').value = comboToString(combo); }
        else if (captureTarget === 'dec') { CONFIG.decreaseHotkey = combo; panel.querySelector('#nwpw-dec').value = comboToString(combo); }
        else { CONFIG.toggleUIHotkey = combo; panel.querySelector('#nwpw-toggle').value = comboToString(combo); }
        saveConfig(CONFIG); stopCapture(); showToast('Shortcut captured');
        return;
    }

    if (suggestionContainer.style.display !== 'none') {
        const items = Array.from(suggestionContainer.querySelectorAll('.suggestion-item'));
        if (items.length === 0) return;
        const originalIndex = highlightedIndex; let newIndex = highlightedIndex;

        switch(e.key) {
            case 'ArrowDown':
                if (highlightedIndex === -1) newIndex = 0;
                else {
                    const current = items[highlightedIndex].getBoundingClientRect();
                    let bestCandidate = -1, minDistance = Infinity;
                    for (let i = 0; i < items.length; i++) {
                        if (i === highlightedIndex) continue;
                        const target = items[i].getBoundingClientRect();
                        if (target.top > current.top + 5) {
                           const distance = Math.sqrt(Math.pow(target.left - current.left, 2) + Math.pow(target.top - current.top, 2));
                           if (distance < minDistance) { minDistance = distance; bestCandidate = i; }
                        }
                    }
                    if (bestCandidate !== -1) newIndex = bestCandidate;
                }
                break;
            case 'ArrowUp':
                 if (highlightedIndex === -1) newIndex = items.length - 1;
                 else if (highlightedIndex > -1) {
                    const current = items[highlightedIndex].getBoundingClientRect();
                    let bestCandidate = -1, minDistance = Infinity;
                     for (let i = 0; i < items.length; i++) {
                        if (i === highlightedIndex) continue;
                        const target = items[i].getBoundingClientRect();
                        if (target.bottom < current.bottom - 5) {
                            const distance = Math.sqrt(Math.pow(target.left - current.left, 2) + Math.pow(target.top - current.top, 2));
                           if (distance < minDistance) { minDistance = distance; bestCandidate = i; }
                        }
                    }
                    if (bestCandidate !== -1) newIndex = bestCandidate;
                }
                break;
            case 'ArrowRight': newIndex = highlightedIndex === -1 ? 0 : Math.min(highlightedIndex + 1, items.length - 1); break;
            case 'ArrowLeft': if (highlightedIndex > -1) newIndex = Math.max(highlightedIndex - 1, 0); break;
            case 'Enter': case 'Tab':
                if (highlightedIndex !== -1) { selectSuggestion(currentSuggestions[highlightedIndex]); e.preventDefault(); e.stopPropagation(); }
                return;
            case 'Escape': hideSuggestions(); e.preventDefault(); e.stopPropagation(); return;
            default: return;
        }

        if (newIndex !== originalIndex) {
            highlightedIndex = newIndex; updateHighlight();
            e.preventDefault(); e.stopPropagation();
        }
    }

    if (matchesHotkey(e, CONFIG.toggleUIHotkey)) { e.preventDefault(); toggleUI(); return; }
    if (matchesHotkey(e, CONFIG.increaseHotkey)) { e.preventDefault(); updateWeight(true); return; }
    if (matchesHotkey(e, CONFIG.decreaseHotkey)) { e.preventDefault(); updateWeight(false); return; }
  }, true);

  let tokenCounterEl = null; let tokenDebounceTimer = null;
  function ensureTokenCounter() {
      if (!tokenCounterEl) {
          tokenCounterEl = document.createElement('div');
          tokenCounterEl.id = 'nwpw-token-counter';
          tokenCounterEl.style.cssText = 'position:fixed;bottom:64px;right:24px;background:rgba(20,20,24,0.85);padding:4px 10px;border:1px solid #333;border-radius:4px;font-size:12px;color:#ccc;z-index:2147483646;';
          document.body.appendChild(tokenCounterEl);
      }
  }

  function updateTokenCounterDebounced(textArea) {
      clearTimeout(tokenDebounceTimer);
      tokenDebounceTimer = setTimeout(() => {
          ensureTokenCounter();
          const text = textArea.value || textArea.textContent || '';
          tokenCounterEl.textContent = `Tokens: ${text.split(/\s+/).filter(Boolean).length}`;
      }, 300);
  }

  document.addEventListener('input', (event) => {
      if (isAdjustingWeight) return;
      const target = event.target;
      if (CONFIG.enableTagSuggester && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
          activeInput = target;
          updateTokenCounterDebounced(target);
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => runAutocomplete(target), 150);
      }
  });

  const observer = new MutationObserver(() => {
      if (currentSuggestions.length > 0 && suggestionContainer.style.display === 'block') { suggestionContainer.style.display = 'block'; }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  /* ---------------------- UI (Panel, Buttons, etc.) ---------------------- */
  let panel, gearBtn, tooltipEl, toastEl, captureNotice, captureTimer = null;

  function updateStatus(message, isError = false, isLoading = false) {
    const statusBar = document.getElementById('nwpw-status-bar');
    const progressBar = document.getElementById('nwpw-panel-progress');
    if (progressBar) progressBar.style.display = isLoading ? 'block' : 'none';
    if (statusBar) { statusBar.innerHTML = `<span>${message}</span>`; statusBar.style.color = isError ? '#ef4444' : 'var(--muted)'; }
  }

  function updateCategoryColorStyles(colors) {
      let styleEl = document.getElementById('nwpw-category-colors-style');
      if (!styleEl) { styleEl = document.createElement('style'); styleEl.id = 'nwpw-category-colors-style'; document.head.appendChild(styleEl); }
      styleEl.textContent = `
        .suggestion-item[data-category="0"] { border-left-color: ${colors['0']}; }
        .suggestion-item[data-category="1"] { border-left-color: ${colors['1']}; }
        .suggestion-item[data-category="3"] { border-left-color: ${colors['3']}; }
        .suggestion-item[data-category="4"] { border-left-color: ${colors['4']}; }
        .suggestion-item.highlighted[data-category="0"] { border-color: ${colors['0']}; }
        .suggestion-item.highlighted[data-category="1"] { border-color: ${colors['1']}; }
        .suggestion-item.highlighted[data-category="3"] { border-color: ${colors['3']}; }
        .suggestion-item.highlighted[data-category="4"] { border-color: ${colors['4']}; }
      `;
  }

  function ensureTooltip() {
    if (tooltipEl) return;
    tooltipEl = document.createElement('div'); tooltipEl.id = 'nwpw-tooltip';
    tooltipEl.style.zIndex = '2147483647'; document.body.appendChild(tooltipEl);
  }
  function bringTooltipToFront() { if (tooltipEl && tooltipEl.parentNode === document.body) { document.body.removeChild(tooltipEl); document.body.appendChild(tooltipEl); } }
  function bindTooltip(el, text) {
    ensureTooltip();
    el.addEventListener('mouseenter', (e) => { bringTooltipToFront(); tooltipEl.textContent = text; tooltipEl.style.display = 'block'; positionTooltip(e); });
    el.addEventListener('mousemove', positionTooltip);
    el.addEventListener('mouseleave', () => { tooltipEl.style.display = 'none'; });
  }
  function positionTooltip(e) { tooltipEl.style.left = (e.clientX + 12) + 'px'; tooltipEl.style.top  = (e.clientY + 12) + 'px'; }

  function ensureToast() {
    if (toastEl) return;
    toastEl = document.createElement('div'); toastEl.id = 'nwpw-toast';
    toastEl.style.zIndex = '2147483647'; document.body.appendChild(toastEl);
  }

  function showToast(msg, ms = 2000) {
    ensureToast(); toastEl.textContent = msg; toastEl.style.visibility = 'hidden'; toastEl.style.display = 'block';
    const flyout = document.getElementById('nwpw-flyout-container');
    if (flyout) {
        const flyoutRect = flyout.getBoundingClientRect(), toastRect = toastEl.getBoundingClientRect();
        toastEl.style.top = `${flyoutRect.top - toastRect.height - 10}px`; toastEl.style.left = `${flyoutRect.left + (flyoutRect.width / 2) - (toastRect.width / 2)}px`;
        toastEl.style.right = 'auto'; toastEl.style.bottom = 'auto';
    } else { toastEl.style.bottom = '72px'; toastEl.style.right = '20px'; }
    toastEl.style.visibility = 'visible';
    setTimeout(() => { toastEl.style.display = 'none'; }, ms);
  }

  function showCaptureNotice(msg) {
    if (!captureNotice) { captureNotice = document.createElement('div'); captureNotice.id = 'nwpw-capture-notice'; captureNotice.style.zIndex = '2147483647'; document.body.appendChild(captureNotice); }
    bringTooltipToFront(); captureNotice.textContent = msg;
    const panelEl = document.getElementById('nwpw-panel');
    if (panelEl && panelEl.style.display !== 'none') {
        const panelRect = panelEl.getBoundingClientRect();
        captureNotice.style.top = `${panelRect.bottom + 10}px`; captureNotice.style.left = `${panelRect.left}px`;
        captureNotice.style.right = 'auto'; captureNotice.style.bottom = 'auto';
    } else { captureNotice.style.bottom = '72px'; captureNotice.style.right = '20px'; }
    captureNotice.style.display = 'block';
  }
  function hideCaptureNotice() { if (captureNotice) captureNotice.style.display = 'none'; }

  function comboToString(hk) { return `${hk.ctrl ? 'Ctrl+' : ''}${hk.alt ? 'Alt+' : ''}${hk.shift ? 'Shift+' : ''}${hk.key}`; }
  function parseCombo(raw, fallback) {
    const txt = (raw || '').trim(); if (!txt) return fallback;
    const parts = txt.split('+'); const key = parts.pop() || fallback.key;
    const flags = new Set(parts.map(p => p.toLowerCase()));
    return { key, ctrl: flags.has('ctrl'), alt: flags.has('alt'), shift: flags.has('shift') };
  }

  let captureTarget = null;
  function startCapture(target) {
    captureTarget = target; isCapturing = true;
    showCaptureNotice(`Press the shortcut for ${target === 'inc' ? 'Increase' : target === 'dec' ? 'Decrease' : 'Toggle UI'}...`);
    if (captureTimer) clearTimeout(captureTimer);
    captureTimer = setTimeout(stopCapture, 6000);
  }
  function stopCapture() { isCapturing = false; captureTarget = null; hideCaptureNotice(); if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; } }

  function hideRestorePreview() {
      const previewEl = document.getElementById('nwpw-restore-preview');
      if (previewEl) { previewEl.classList.remove('nwpw-slide-in-right'); previewEl.classList.add('nwpw-fade-out-left'); setTimeout(() => previewEl.remove(), 200); }
  }

  function showRestorePreview(savedPrompts) {
      hideRestorePreview();
      const previewEl = document.createElement('div'); previewEl.id = 'nwpw-restore-preview';
      let contentHTML = ''; const fieldNames = { base: 'Base Prompt', uc: 'Negative Prompt' };
      for (const key in savedPrompts) {
          if (savedPrompts[key]) {
              contentHTML += `<div class="preview-item"><div class="preview-label">${fieldNames[key] || key}</div><div class="preview-prompt">${savedPrompts[key]}</div></div>`;
          }
      }
      previewEl.innerHTML = `<h3>Restore Prompts</h3><div class="preview-content-area">${contentHTML}</div><div class="preview-buttons"><button id="nwpw-preview-cancel">Cancel</button><button id="nwpw-preview-ok" class="primary">Restore</button></div>`;
      document.body.appendChild(previewEl);
      previewEl.querySelector('#nwpw-preview-ok').addEventListener('click', () => { applyPrompts(savedPrompts); hideRestorePreview(); });
      previewEl.querySelector('#nwpw-preview-cancel').addEventListener('click', hideRestorePreview);
      requestAnimationFrame(() => { previewEl.classList.add('nwpw-slide-in-right'); });
  }

  function createMainButtons() {
      if (document.getElementById('nwpw-flyout-container')) return;
      const ICONS = {
          save: `<svg viewBox="0 0 24 24"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2-2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>`,
          restore: `<svg viewBox="0 0 24 24"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/></svg>`,
          settings: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`,
          tools: `<svg viewBox="0 0 24 24"><g transform="translate(-3, 0)"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></g></svg>`
      };
      const container = document.createElement('div'); container.id = 'nwpw-flyout-container';
      gearBtn = document.createElement('button'); gearBtn.id = 'nwpw-settings-btn'; gearBtn.className = 'nwpw-bar-btn nwpw-flyout-item'; gearBtn.innerHTML = ICONS.settings; gearBtn.addEventListener('click', toggleUI); bindTooltip(gearBtn, 'Open Settings Panel (Ctrl+;)');
      const restoreBtn = document.createElement('button'); restoreBtn.id = 'nwpw-restore-prompts'; restoreBtn.className = 'nwpw-bar-btn nwpw-flyout-item'; restoreBtn.innerHTML = ICONS.restore; restoreBtn.addEventListener('click', restorePrompts); bindTooltip(restoreBtn, 'Restore previously saved prompts.');
      const saveBtn = document.createElement('button'); saveBtn.id = 'nwpw-save-prompts'; saveBtn.className = 'nwpw-bar-btn nwpw-flyout-item'; saveBtn.innerHTML = ICONS.save; saveBtn.addEventListener('click', savePrompts); bindTooltip(saveBtn, 'Save all current prompts.');
      const triggerBtn = document.createElement('button'); triggerBtn.id = 'nwpw-main-trigger'; triggerBtn.className = 'nwpw-bar-btn'; triggerBtn.innerHTML = ICONS.tools; bindTooltip(triggerBtn, 'Prompt Tools');
      
      container.appendChild(gearBtn); container.appendChild(restoreBtn); container.appendChild(saveBtn); container.appendChild(triggerBtn);
      document.body.appendChild(container);

      try {
          const savedPos = JSON.parse(localStorage.getItem(FLYOUT_POS_KEY));
          if (savedPos && typeof savedPos.right === 'number' && typeof savedPos.bottom === 'number') {
              container.style.right = `${savedPos.right}px`; container.style.bottom = `${savedPos.bottom}px`;
          }
      } catch {}
      
      let isDragging = false, startX, startY, startRight, startBottom;
      triggerBtn.addEventListener('mousedown', (e) => {
          isDragging = true; startX = e.clientX; startY = e.clientY;
          const rect = container.getBoundingClientRect(); startRight = window.innerWidth - rect.right; startBottom = window.innerHeight - rect.bottom;
          container.style.transition = 'none'; e.preventDefault();
      });
      document.addEventListener('mousemove', (e) => {
          if (!isDragging) return;
          container.style.right = `${startRight - (e.clientX - startX)}px`; container.style.bottom = `${startBottom - (e.clientY - startY)}px`;
      });
      document.addEventListener('mouseup', () => {
          if (!isDragging) return; isDragging = false; container.style.transition = '';
          const finalRect = container.getBoundingClientRect();
          localStorage.setItem(FLYOUT_POS_KEY, JSON.stringify({ right: window.innerWidth - finalRect.right, bottom: window.innerHeight - finalRect.bottom }));
      });
  }

  function createUI() {
    if (document.getElementById('nwpw-panel')) return;
    panel = document.createElement('div'); panel.id = 'nwpw-panel'; panel.style.display = 'none';
    const pos = JSON.parse(localStorage.getItem(POS_KEY) || '{}');
    panel.style.left = (pos.left ?? 24) + 'px'; panel.style.top  = (pos.top  ?? 24) + 'px';
    panel.innerHTML = `
      <div class="header" id="nwpw-drag-bar" data-tip="Click and hold to drag this panel.">
        <h2>Prompt Tools Settings</h2>
        <div style="display:flex;gap:10px;align-items:center;">
          <span class="drag-hint">drag me</span>
          <button id="nwpw-close" aria-label="Close" data-tip="Close the settings panel.">✕</button>
        </div>
      </div>
      <h3 class="section-header">Tag Suggester</h3>
       <div class="row" style="grid-template-columns: auto 1fr; align-items: end; gap: 16px;">
           <div><label>Enable</label><label class="nwpw-switch" data-tip="Enable or disable real-time tag suggestions while typing."><input id="nwpw-suggester-toggle" type="checkbox"><span class="nwpw-slider"></span></label></div>
           <div style="flex-grow: 1;"><label data-tip="URL for the tag data CSV file.">Tag Source URL</label><div class="inline"><input id="nwpw-tags-url" type="text" style="flex-grow:1;"><button id="nwpw-fetch-tags" type="button" data-tip="Fetch new tags from the URL. This will clear your current tag cache." style="white-space: nowrap;">Fetch</button></div></div>
        </div>
      <div class="row four-col" style="align-items: center;">
          <div><label>General</label><input id="nwpw-color-0" type="color"></div>
          <div><label>Artist</label><input id="nwpw-color-1" type="color"></div>
          <div><label>Copyright</label><input id="nwpw-color-3" type="color"></div>
          <div><label>Character</label><input id="nwpw-color-4" type="color"></div>
      </div>
      <h3 class="section-header">Weight Controls</h3>
      <div class="row">
        <div><label data-tip="The amount to increase/decrease weight with each keypress (e.g., 1.1 -> 1.2).">Weight Step</label><input id="nwpw-step" type="number" step="0.1" min="0.1"></div>
        <div><label data-tip="Set the keyboard shortcut to show or hide this panel.">Toggle UI Shortcut</label><div class="inline"> <input id="nwpw-toggle" type="text"><button id="nwpw-cap-toggle" type="button">⌨</button> </div></div>
      </div>
      <div class="row">
        <div><label data-tip="Set the keyboard shortcut to increase prompt weight.">Increase Shortcut</label><div class="inline"> <input id="nwpw-inc" type="text"><button id="nwpw-cap-inc" type="button">⌨</button> </div><div class="shortcut-note">Example: Ctrl+ArrowUp</div></div>
        <div><label data-tip="Set the keyboard shortcut to decrease prompt weight.">Decrease Shortcut</label><div class="inline"> <input id="nwpw-dec" type="text"><button id="nwpw-cap-dec" type="button">⌨</button> </div><div class="shortcut-note">Example: Ctrl+ArrowDown</div></div>
      </div>
      <div class="row">
        <div><label data-tip="The initial weight applied when you increase weight on an unwrapped prompt.">Insert Up Weight</label><input id="nwpw-upw" type="number" step="0.1" min="0"></div>
        <div><label data-tip="The initial weight applied when you decrease weight on an unwrapped prompt.">Insert Down Weight</label><input id="nwpw-dnw" type="number" step="0.1" min="0"></div>
      </div>
      <div class="btns">
        <button id="nwpw-reset" data-tip="Reset all settings to their original values.">Reset Settings</button>
        <button id="nwpw-save" class="primary" data-tip="Apply and save your changes.">Save</button>
      </div>
      <div class="footer" style="display:flex; justify-content: space-between; align-items: center; margin-top:12px; font-size:12px; color:var(--muted);">
        <span id="nwpw-status-bar" style="font-size: 11px; flex-grow: 1; text-align: left; min-height: 16px;"></span>
      </div>
      <div id="nwpw-panel-progress"></div>
    `;
    document.body.appendChild(panel);

    const incEl = panel.querySelector('#nwpw-inc'), decEl = panel.querySelector('#nwpw-dec'), togEl = panel.querySelector('#nwpw-toggle');
    const stepEl= panel.querySelector('#nwpw-step'), upwEl = panel.querySelector('#nwpw-upw'), dnwEl = panel.querySelector('#nwpw-dnw');
    const suggesterEl = panel.querySelector('#nwpw-suggester-toggle'), tagsUrlEl = panel.querySelector('#nwpw-tags-url'), fetchTagsBtn = panel.querySelector('#nwpw-fetch-tags');
    const color0 = panel.querySelector('#nwpw-color-0'), color1 = panel.querySelector('#nwpw-color-1'), color3 = panel.querySelector('#nwpw-color-3'), color4 = panel.querySelector('#nwpw-color-4');

    incEl.value = comboToString(CONFIG.increaseHotkey); decEl.value = comboToString(CONFIG.decreaseHotkey); togEl.value = comboToString(CONFIG.toggleUIHotkey);
    stepEl.value = CONFIG.weightStep; upwEl.value = CONFIG.insertUpWeight; dnwEl.value = CONFIG.insertDownWeight;
    suggesterEl.checked = CONFIG.enableTagSuggester; tagsUrlEl.value = CONFIG.tagSourceUrl;
    color0.value = CONFIG.categoryColors['0']; color1.value = CONFIG.categoryColors['1']; color3.value = CONFIG.categoryColors['3']; color4.value = CONFIG.categoryColors['4'];

    panel.querySelector('#nwpw-cap-inc').addEventListener('click', () => startCapture('inc'));
    panel.querySelector('#nwpw-cap-dec').addEventListener('click', () => startCapture('dec'));
    panel.querySelector('#nwpw-cap-toggle').addEventListener('click', () => startCapture('toggle'));
    fetchTagsBtn.addEventListener('click', async () => {
        const newUrl = tagsUrlEl.value.trim();
        if (!newUrl) { showToast("URL cannot be empty.", 3000); return; }
        CONFIG.tagSourceUrl = newUrl; saveConfig(CONFIG);
        await GM_deleteValue(TAG_CACHE_KEY); await GM_deleteValue(ALIAS_CACHE_KEY);
        wordTrie = null; invertedIndex = new Map();
        fetchAndProcessTags(newUrl); showToast("Fetching new tags...");
    });
    
    const dragBar = panel.querySelector('#nwpw-drag-bar');
    let dragging = false, startX=0, startY=0, startLeft=0, startTop=0;
    dragBar.addEventListener('mousedown', (e) => {
      dragging = true; startX = e.clientX; startY = e.clientY;
      startLeft = parseInt(panel.style.left || '24', 10); startTop  = parseInt(panel.style.top  || '24', 10); e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return; panel.style.left = (startLeft + e.clientX - startX) + 'px'; panel.style.top  = (startTop  + e.clientY - startY) + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!dragging) return; dragging = false;
      localStorage.setItem(POS_KEY, JSON.stringify({ left: parseInt(panel.style.left, 10) || 24, top:  parseInt(panel.style.top, 10)  || 24 }));
    });
    
    panel.querySelector('#nwpw-close').addEventListener('click', closeUI);
    panel.querySelector('#nwpw-reset').addEventListener('click', () => {
      CONFIG = { ...DEFAULTS }; saveConfig(CONFIG);
      panel.remove(); panel = null; createUI(); openUI();
      updateCategoryColorStyles(CONFIG.categoryColors); showToast('Defaults restored');
    });
    panel.querySelector('#nwpw-save').addEventListener('click', () => {
      CONFIG.increaseHotkey = parseCombo(incEl.value, DEFAULTS.increaseHotkey); CONFIG.decreaseHotkey = parseCombo(decEl.value, DEFAULTS.decreaseHotkey); CONFIG.toggleUIHotkey = parseCombo(togEl.value, DEFAULTS.toggleUIHotkey);
      CONFIG.weightStep  = Math.max(0.1, parseFloat(stepEl.value) || DEFAULTS.weightStep); CONFIG.insertUpWeight   = Math.max(0, parseFloat(upwEl.value) || DEFAULTS.insertUpWeight); CONFIG.insertDownWeight = Math.max(0, parseFloat(dnwEl.value) || DEFAULTS.insertDownWeight);
      CONFIG.enableTagSuggester = suggesterEl.checked; CONFIG.tagSourceUrl = tagsUrlEl.value.trim();
      CONFIG.categoryColors['0'] = color0.value; CONFIG.categoryColors['1'] = color1.value; CONFIG.categoryColors['3'] = color3.value; CONFIG.categoryColors['4'] = color4.value;
      saveConfig(CONFIG); updateCategoryColorStyles(CONFIG.categoryColors);
      if (!CONFIG.enableTagSuggester) hideSuggestions();
      showToast('Settings saved');
    });
    panel.querySelectorAll('[data-tip]').forEach(el => bindTooltip(el, el.getAttribute('data-tip')));
  }

  function openUI() { if (!panel) createUI(); panel.style.display = 'block'; requestAnimationFrame(() => panel.classList.add('nwpw-open')); }
  function closeUI() { if (!panel) return; panel.classList.remove('nwpw-open'); setTimeout(() => { if (panel) panel.style.display = 'none'; }, 180); }
  function toggleUI() {
    if (!panel) { createUI(); openUI(); return; }
    if (panel.style.display === 'none' || !panel.classList.contains('nwpw-open')) openUI(); else closeUI();
  }

  function init() {
    updateCategoryColorStyles(CONFIG.categoryColors);
    createMainButtons();
    createUI();
    if(CONFIG.enableTagSuggester) { loadTags(); }
    document.body.appendChild(suggestionContainer);
    if (localStorage.getItem(FIRST_RUN_KEY) === null) setTimeout(() => { localStorage.setItem(FIRST_RUN_KEY, 'false'); }, 1000);
  }

  /* --- A1111 Loader Hook --- */
  onUiLoaded(function() {
      init();
  });

})();