import { language } from './i18n';

/** Rebuild a modal in the selected language while keeping the user's draft. */
export function dialogLanguage(dialog: HTMLDialogElement, rebuild: () => void) {
  const form = dialog.querySelector('form')!;
  const label = document.createElement('label');
  label.textContent = language.t('language');
  const select = document.createElement('select');
  select.dataset.language = '';
  select.setAttribute('aria-label', language.t('language'));
  select.add(new Option(language.t('english'), 'en'));
  select.add(new Option(language.t('chinese'), 'zh-CN'));
  select.value = language.locale();
  label.append(select);
  form.querySelector('.bar')!.append(label);
  select.onchange = () => {
    const draft = Array.from(
      form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input,select:not([data-language]),textarea',
      ),
      (control) => ({ value: control.value, checked: control instanceof HTMLInputElement && control.checked }),
    );
    const rowCount = form.querySelectorAll('[data-members] .member').length;
    const openDetails = Array.from(form.querySelectorAll('details'), (detail) => detail.open);
    language.select(select.value);
    dialog.dispatchEvent(new CustomEvent('synax-locale', { bubbles: true }));
    rebuild();
    const next = dialog.querySelector('form')!;
    const existingRows = next.querySelectorAll('[data-members] .member').length;
    const addMember = next.querySelector<HTMLButtonElement>('[data-member]');
    for (let i = existingRows; i < rowCount; i++) addMember?.click();
    const controls = Array.from(
      next.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input,select:not([data-language]),textarea',
      ),
    );
    controls.forEach((control, index) => {
      if (control instanceof HTMLSelectElement && draft[index]) {
        control.value = draft[index].value;
        control.dispatchEvent(new Event('change'));
      }
    });
    controls.forEach((control, index) => {
      const value = draft[index];
      if (!value) return;
      control.value = value.value;
      if (control instanceof HTMLInputElement) control.checked = value.checked;
      if (control instanceof HTMLInputElement) control.dispatchEvent(new Event('input'));
    });
    next.dispatchEvent(new Event('change'));
    next.querySelectorAll('details').forEach((detail, index) => {
      detail.open = openDetails[index] ?? detail.open;
    });
    next.querySelector<HTMLSelectElement>('[data-language]')?.focus();
  };
}
