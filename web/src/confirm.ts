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
