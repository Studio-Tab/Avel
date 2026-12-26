import { StrictMode, startTransition, type ReactNode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';

/**
 * Renders a page into <div id="root">. The root div has `display: contents` (set in each index.html),
 * so for layout and CSS the page's elements behave as direct children of <body>, like before.
 * A page the server already drew (client/ssr.tsx) is taken over as it is; an empty root is drawn here.
 */
export function mount(page: ReactNode): void {
	const root = document.getElementById('root');
	if (!root) throw new Error('#root not found');
	const tree = <StrictMode>{page}</StrictMode>;
	// a difference from the server's HTML is repaired by React itself: noted, not reported as an error
	// (as a transition, in small steps: a tap or a scroll meanwhile is not kept waiting)
	if (root.firstElementChild) startTransition(() => void hydrateRoot(root, tree, { onRecoverableError: (error) => console.warn(error) }));
	else createRoot(root).render(tree);
}
