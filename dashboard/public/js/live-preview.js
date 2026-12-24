/**
 * Live Side-by-Side Discord Embed & Reaction Role Previewer
 */

document.addEventListener('DOMContentLoaded', () => {
  const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const isHttpUrl = (u) => {
    if (!u || typeof u !== 'string') return false;
    try {
      const parsed = new URL(u.trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch { return false; }
  };

  // --- A. Standalone Embed Studio Live Preview (All Slots) ---
  const embedForm = document.getElementById('embed-builder-form');
  if (embedForm) {
    const inputAuthorName = document.getElementById('embed_author_name');
    const inputAuthorIcon = document.getElementById('embed_author_icon');
    const inputAuthorUrl = document.getElementById('embed_author_url');
    const inputTitle = document.getElementById('embed_title');
    const inputTitleUrl = document.getElementById('embed_title_url');
    const inputDesc = document.getElementById('embed_description');
    const inputColor = document.getElementById('embed_color');
    const inputThumb = document.getElementById('embed_thumbnail');
    const inputImage = document.getElementById('embed_image');
    const inputFooter = document.getElementById('embed_footer');
    const inputFooterIcon = document.getElementById('embed_footer_icon');
    const inputTimestamp = document.getElementById('embed_timestamp');
    const fieldsHidden = document.getElementById('embed_fields_json');
    const fieldsContainer = document.getElementById('studio-fields-container');
    const addFieldBtn = document.getElementById('studio-add-field-btn');

    const previewContainer = document.getElementById('preview_embed_box');
    const pvAuthor = document.getElementById('preview_embed_author');
    const pvAuthorIcon = document.getElementById('preview_embed_author_icon');
    const pvAuthorText = document.getElementById('preview_embed_author_text');
    const pvTitleWrap = document.getElementById('preview_embed_title_wrap');
    const previewDesc = document.getElementById('preview_embed_desc');
    const previewThumb = document.getElementById('preview_embed_thumb');
    const pvFields = document.getElementById('preview_embed_fields');
    const previewImage = document.getElementById('preview_embed_image');
    const pvFooterText = document.getElementById('preview_embed_footer_text');
    const pvFooterIcon = document.getElementById('preview_embed_footer_icon');
    const pvTs = document.getElementById('preview_embed_timestamp');

    let studioFields = [];
    const syncStudioFieldsHidden = () => {
      if (fieldsHidden) fieldsHidden.value = JSON.stringify(studioFields);
    };

    const renderStudioFields = () => {
      if (!fieldsContainer) return;
      fieldsContainer.innerHTML = studioFields.map((f, idx) => `
        <div class="grid grid-cols-12 gap-1 items-center">
          <input type="text" data-sf-idx="${idx}" data-sf-key="name" value="${escHtml(f.name).replace(/"/g, '&quot;')}" placeholder="Name" class="col-span-3 px-2 py-1 text-[11px]">
          <input type="text" data-sf-idx="${idx}" data-sf-key="value" value="${escHtml(f.value).replace(/"/g, '&quot;')}" placeholder="Value" class="col-span-4 px-2 py-1 text-[11px]">
          <label class="col-span-2 flex items-center gap-1 text-[10px] text-[#A1A1AA]">
            <input type="checkbox" data-sf-idx="${idx}" data-sf-key="inline" ${f.inline ? 'checked' : ''} class="accent-[var(--accent)]">
            <span>Inline</span>
          </label>
          <div class="col-span-3 flex items-center justify-end gap-0.5">
            <button type="button" data-sf-move="${idx}" data-sf-delta="-1" ${idx === 0 ? 'disabled' : ''} class="p-1 text-[#A1A1AA] hover:text-white disabled:opacity-30"><i data-lucide="chevron-up" class="w-3 h-3"></i></button>
            <button type="button" data-sf-move="${idx}" data-sf-delta="1" ${idx === studioFields.length - 1 ? 'disabled' : ''} class="p-1 text-[#A1A1AA] hover:text-white disabled:opacity-30"><i data-lucide="chevron-down" class="w-3 h-3"></i></button>
            <button type="button" data-sf-del="${idx}" class="p-1 text-[#A1A1AA] hover:text-[#EF4444]"><i data-lucide="x" class="w-3 h-3"></i></button>
          </div>
        </div>
      `).join('');
      if (window.lucide) window.lucide.createIcons();

      fieldsContainer.querySelectorAll('[data-sf-idx]').forEach(el => {
        el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
          const i = Number(el.getAttribute('data-sf-idx'));
          const k = el.getAttribute('data-sf-key');
          if (studioFields[i]) {
            studioFields[i][k] = el.type === 'checkbox' ? el.checked : el.value;
            syncStudioFieldsHidden();
            updateEmbedPreview();
          }
        });
      });
      fieldsContainer.querySelectorAll('[data-sf-move]').forEach(btn => {
        btn.addEventListener('click', () => {
          const i = Number(btn.getAttribute('data-sf-move'));
          const d = Number(btn.getAttribute('data-sf-delta'));
          const t = i + d;
          if (t < 0 || t >= studioFields.length) return;
          const [moved] = studioFields.splice(i, 1);
          studioFields.splice(t, 0, moved);
          syncStudioFieldsHidden();
          renderStudioFields();
          updateEmbedPreview();
        });
      });
      fieldsContainer.querySelectorAll('[data-sf-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          studioFields.splice(Number(btn.getAttribute('data-sf-del')), 1);
          syncStudioFieldsHidden();
          renderStudioFields();
          updateEmbedPreview();
        });
      });
    };

    if (addFieldBtn) {
      addFieldBtn.addEventListener('click', () => {
        if (studioFields.length >= 25) return;
        studioFields.push({ name: 'Field Name', value: 'Value', inline: true });
        syncStudioFieldsHidden();
        renderStudioFields();
        updateEmbedPreview();
      });
    }

    function updateEmbedPreview() {
      const aName = (inputAuthorName?.value || '').trim();
      const aIcon = (inputAuthorIcon?.value || '').trim();
      const aUrl = (inputAuthorUrl?.value || '').trim();
      if (pvAuthor) pvAuthor.classList.toggle('hidden', !aName);
      if (pvAuthorText) {
        if (isHttpUrl(aUrl)) {
          pvAuthorText.innerHTML = `<a href="${escHtml(aUrl)}" target="_blank" rel="noopener noreferrer" class="hover:underline">${escHtml(aName)}</a>`;
        } else {
          pvAuthorText.textContent = aName;
        }
      }
      if (pvAuthorIcon) {
        const okAI = isHttpUrl(aIcon);
        pvAuthorIcon.classList.toggle('hidden', !okAI);
        if (okAI) pvAuthorIcon.src = aIcon;
      }

      const tVal = inputTitle?.value || 'Embed Title Preview';
      const tUrl = (inputTitleUrl?.value || '').trim();
      if (pvTitleWrap) {
        if (isHttpUrl(tUrl)) {
          pvTitleWrap.innerHTML = `<a id="preview_embed_title" href="${escHtml(tUrl)}" target="_blank" rel="noopener noreferrer" class="text-[#00A8FC] hover:underline">${escHtml(tVal)}</a>`;
        } else {
          pvTitleWrap.innerHTML = `<span id="preview_embed_title" class="text-[#FAFAFA]">${escHtml(tVal)}</span>`;
        }
      }

      if (previewDesc) previewDesc.textContent = inputDesc?.value || 'This is how your Discord embed announcement will look in real-time...';
      if (previewContainer && inputColor) previewContainer.style.borderLeftColor = inputColor.value;

      if (previewThumb) {
        const okT = isHttpUrl(inputThumb?.value || '');
        previewThumb.classList.toggle('hidden', !okT);
        if (okT) previewThumb.src = inputThumb.value.trim();
      }

      if (previewImage) {
        const okI = isHttpUrl(inputImage?.value || '');
        previewImage.classList.toggle('hidden', !okI);
        if (okI) previewImage.src = inputImage.value.trim();
      }

      if (pvFields) {
        pvFields.innerHTML = studioFields.map(f => `
          <div class="${f.inline ? 'col-span-1' : 'col-span-2'}">
            <div class="text-[11px] font-semibold text-[#FAFAFA]">${escHtml(f.name || '—')}</div>
            <div class="text-[11px] text-[#A1A1AA]">${escHtml(f.value || '—')}</div>
          </div>
        `).join('');
      }

      if (pvFooterText) pvFooterText.textContent = inputFooter?.value || 'Powered by OmniBots';
      if (pvFooterIcon) {
        const okFI = isHttpUrl(inputFooterIcon?.value || '');
        pvFooterIcon.classList.toggle('hidden', !okFI);
        if (okFI) pvFooterIcon.src = inputFooterIcon.value.trim();
      }
      if (pvTs && inputTimestamp) pvTs.classList.toggle('hidden', !inputTimestamp.checked);
    }

    [
      inputAuthorName, inputAuthorIcon, inputAuthorUrl,
      inputTitle, inputTitleUrl, inputDesc, inputColor,
      inputThumb, inputImage, inputFooter, inputFooterIcon, inputTimestamp
    ].forEach(el => {
      if (!el) return;
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', updateEmbedPreview);
    });

    updateEmbedPreview();
  }

  // --- B. Reaction Role Panel Preview ---
  const rrForm = document.getElementById('rr-builder-form');
  if (rrForm) {
    const inputPanelTitle = document.getElementById('panel_title');
    const inputPanelDesc = document.getElementById('panel_desc');
    const previewPanelTitle = document.getElementById('preview_rr_title');
    const previewPanelDesc = document.getElementById('preview_rr_desc');

    function updateRrPreview() {
      if (previewPanelTitle) previewPanelTitle.textContent = inputPanelTitle?.value || 'Select Your Roles';
      if (previewPanelDesc) previewPanelDesc.textContent = inputPanelDesc?.value || 'Click the buttons below to receive or remove roles:';
    }

    if (inputPanelTitle) inputPanelTitle.addEventListener('input', updateRrPreview);
    if (inputPanelDesc) inputPanelDesc.addEventListener('input', updateRrPreview);
    updateRrPreview();
  }
});
