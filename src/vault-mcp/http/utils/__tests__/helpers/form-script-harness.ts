type FormScriptHarness = {
  form: EventTarget & {
    dataset: { feedbackReset: string | undefined }
    classList: {
      add: (name: string) => Set<string>
      remove: (name: string) => boolean
      contains: (name: string) => boolean
      toggle: (name: string, force: boolean) => boolean
    }
  }
  formClasses: Set<string>
  pageDocument: EventTarget
  pageWindow: EventTarget
  createSubmitEvent: (button: object) => Event
  press: (button: object) => boolean
}

/** The stand-in DOM has no tree, so submission dispatches at both bubbling targets. */
export const createFormScriptHarness = ({
  feedbackReset,
  pageDocument = new EventTarget(),
  pageWindow = new EventTarget(),
}: {
  feedbackReset: string | undefined
  pageDocument?: EventTarget
  pageWindow?: EventTarget
}): FormScriptHarness => {
  const formClasses = new Set<string>()
  const form = Object.assign(new EventTarget(), {
    dataset: { feedbackReset },
    classList: {
      add: (name: string) => formClasses.add(name),
      remove: (name: string) => formClasses.delete(name),
      contains: (name: string) => formClasses.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) {
          formClasses.add(name)
          return true
        }
        formClasses.delete(name)
        return false
      },
    },
  })
  const createSubmitEvent = (button: object): Event => {
    return Object.defineProperties(new Event("submit", { cancelable: true }), {
      target: { value: form },
      submitter: { value: button },
    })
  }
  const press = (button: object): boolean => {
    const submitEvent = createSubmitEvent(button)
    form.dispatchEvent(submitEvent)
    return pageDocument.dispatchEvent(submitEvent)
  }
  return { form, formClasses, pageDocument, pageWindow, createSubmitEvent, press }
}
