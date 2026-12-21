/**
 * Reactive state of the steps each transformation run went through, backed by
 * the workspace table that `transformer` writes them to.
 */
import { fromTable } from '@epicenter/svelte';
import { workspace } from '$lib/client';

/** Step run row type inferred from the workspace table schema. */
export type TransformationStepRun = ReturnType<
	typeof workspace.tables.transformationStepRuns.getAllValid
>[number];

function createTransformationStepRuns() {
	const map = fromTable(workspace.tables.transformationStepRuns);

	return {
		/** A run's steps, in the order they ran */
		getByRunId(transformationRunId: string): TransformationStepRun[] {
			return Array.from(map.values())
				.filter(
					(stepRun) => stepRun.transformationRunId === transformationRunId,
				)
				.sort((a, b) => a.order - b.order);
		},
	};
}

export const transformationStepRuns = createTransformationStepRuns();
