/**
 * Asks a yes-or-no question in a dialog inside the page. Unlike the browser's
 * `confirm`, it doesn't block the page or open a window outside it.
 * Resolves true when the person confirms; Esc or Cancel resolves false.
 */
export function askConfirm(message: string, confirmLabel: string, danger = false): Promise<boolean> {
  const dialog = document.createElement('dialog')
  dialog.className = 'confirm-dialog'
  const form = document.createElement('form')
  form.method = 'dialog'
  const text = document.createElement('p')
  text.textContent = message
  const actions = document.createElement('div')
  actions.className = 'dialog-actions'
  const cancel = Object.assign(document.createElement('button'), { type: 'submit', value: 'cancel', textContent: 'Cancel' })
  const confirm = Object.assign(document.createElement('button'), { type: 'submit', value: 'confirm', textContent: confirmLabel })
  confirm.className = danger ? 'danger' : 'primary'
  actions.append(cancel, confirm)
  form.append(text, actions)
  dialog.append(form)
  document.body.append(dialog)
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'confirm')
      dialog.remove()
    }, { once: true })
    dialog.showModal()
    confirm.focus()
  })
}

/**
 * Asks for a line of text in a dialog inside the page. Resolves with the text when
 * the person confirms (Enter or the confirm button), undefined for Esc or Cancel.
 */
export function askText(message: string, confirmLabel: string, initial = '', maxLength = 200): Promise<string | undefined> {
  const dialog = document.createElement('dialog')
  dialog.className = 'confirm-dialog'
  const form = document.createElement('form')
  form.method = 'dialog'
  const label = document.createElement('label')
  label.className = 'text-dialog-label'
  const input = Object.assign(document.createElement('input'), { type: 'text', value: initial, maxLength })
  label.append(message, input)
  const actions = document.createElement('div')
  actions.className = 'dialog-actions'
  const cancel = Object.assign(document.createElement('button'), { type: 'submit', value: 'cancel', textContent: 'Cancel' })
  const confirm = Object.assign(document.createElement('button'), { type: 'submit', value: 'confirm', textContent: confirmLabel, className: 'primary' })
  actions.append(cancel, confirm)
  form.append(label, actions)
  dialog.append(form)
  document.body.append(dialog)
  // Enter would press the first button, Cancel.
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    dialog.close('confirm')
  })
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'confirm' ? input.value : undefined)
      dialog.remove()
    }, { once: true })
    dialog.showModal()
    input.select()
  })
}
