/**
 * A small React-shaped hook runtime for rendering one component inside a vm
 * context.  It is deliberately faithful about three things the loading states
 * depend on: refs survive a re-render, useMemo/useCallback are
 * dependency-stable, and effects run after the render that queued them.
 */
export function createHookRuntime() {
  const stateValues = [];
  let stateIndex = 0;
  let stateVersion = 0;
  const useState = (initialValue) => {
    const index = stateIndex;
    stateIndex += 1;
    if (!(index in stateValues)) {
      stateValues[index] = typeof initialValue === "function" ? initialValue() : initialValue;
    }
    return [stateValues[index], (nextValue) => {
      const resolved = typeof nextValue === "function" ? nextValue(stateValues[index]) : nextValue;
      if (!Object.is(resolved, stateValues[index])) stateVersion += 1;
      stateValues[index] = resolved;
    }];
  };

  const refValues = [];
  let refIndex = 0;
  const useRef = (value) => {
    const index = refIndex;
    refIndex += 1;
    if (!(index in refValues)) refValues[index] = { current: value };
    return refValues[index];
  };

  const sameDeps = (previous, deps) => Boolean(
    previous && deps && previous.deps
    && deps.length === previous.deps.length
    && deps.every((dep, position) => Object.is(dep, previous.deps[position])),
  );

  const memoValues = [];
  let memoIndex = 0;
  const useMemo = (factory, deps) => {
    const index = memoIndex;
    memoIndex += 1;
    if (sameDeps(memoValues[index], deps)) return memoValues[index].value;
    memoValues[index] = { deps, value: factory() };
    return memoValues[index].value;
  };
  const useCallback = (callback, deps) => {
    const index = memoIndex;
    memoIndex += 1;
    if (sameDeps(memoValues[index], deps)) return memoValues[index].value;
    memoValues[index] = { deps, value: callback };
    return callback;
  };

  const effectRecords = [];
  let effectIndex = 0;
  let queuedEffects = [];
  const useEffect = (callback, deps) => {
    const index = effectIndex;
    effectIndex += 1;
    if (sameDeps(effectRecords[index], deps)) return;
    queuedEffects.push({ index, callback, deps });
  };
  const flushEffects = () => {
    const pending = queuedEffects;
    queuedEffects = [];
    for (const effect of pending) {
      effectRecords[effect.index]?.cleanup?.();
      effectRecords[effect.index] = { deps: effect.deps, cleanup: effect.callback() ?? null };
    }
  };

  // A store is read again at every render here; nothing re-renders by itself, so there is nothing to subscribe.
  const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();

  const hooks = { useCallback, useEffect, useLayoutEffect: useEffect, useMemo, useRef, useState, useSyncExternalStore };

  /** Render until the effects stop producing new state, the way React settles. */
  const render = (component, props) => {
    const pass = () => {
      stateIndex = 0;
      refIndex = 0;
      memoIndex = 0;
      effectIndex = 0;
      const tree = component(props);
      flushEffects();
      return tree;
    };
    let tree = pass();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const before = stateVersion;
      tree = pass();
      if (stateVersion === before) break;
    }
    return tree;
  };

  return { hooks, render, stateChanges: () => stateVersion };
}

/**
 * A JSX runtime that builds plain { type, key, props } trees. Components in
 * `inline` are called on the spot and replaced by what they return; that is
 * only right for components without hooks, such as the stateless pieces
 * PracticePlayer is split into (see playerParts.mjs).
 */
export const jsxRuntime = (inline = new Set()) => {
  const jsx = (type, elementProps, key) => (inline.has(type)
    ? type(elementProps ?? {})
    : { type, key, props: elementProps ?? {} });
  return { Fragment: Symbol("Fragment"), jsx, jsxs: jsx };
};

export function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  const children = node.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

export function findElements(node, predicate, matches = []) {
  if (!node || typeof node !== "object") return matches;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, matches);
    return matches;
  }
  if (predicate(node)) matches.push(node);
  const children = node.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    findElements(child, predicate, matches);
  }
  return matches;
}

/** Every element carrying this exact text somewhere in its children. */
export const findByText = (node, text) => findElement(node, (candidate) => {
  const children = candidate.props?.children;
  return Array.isArray(children) ? children.includes(text) : children === text;
});
