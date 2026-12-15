// Use the resolved model's basename, even inside a custom routing group.
export function isGPT(model) {
    return /^(?:auto[-_.])?(?:chat)?gpt(?:$|[-_.:]|[0-9])/i.test(model.slice(model.lastIndexOf('/') + 1).trim());
}
