/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * The workspace's shared task list, synced to every collaborator, and the
 * AI step breakdown.
 */
import { useCallback, useEffect, useMemo } from 'react'
import { useYDoc, useYArray, useYMap } from '../../hooks/useYjs'
import { usePermissions } from '../../hooks/usePermissions'
import { useAppStore } from '../../stores/appStore'
import { useModelStore } from '../../stores/modelStore'
import { offlineLLMService, type ChatMessage as LLMMessage } from '../../services/offlineLLMService'
import { aiService, pickProvider } from '../../services/aiService'

export type TaskStatus = 'todo' | 'in-progress' | 'done'
export type TaskPriority = 'low' | 'medium' | 'high'

export interface Subtask {
    id: string
    title: string
    completed: boolean
}

export interface Task {
    id: string
    title: string
    description?: string
    status: TaskStatus
    priority: TaskPriority
    tags: string[]
    createdAt: number
    dueDate?: number
    subtasks?: Subtask[]
    assignee?: string
}

export const COLUMNS: Array<{ id: TaskStatus; title: string }> = [
    { id: 'todo', title: 'To do' },
    { id: 'in-progress', title: 'In progress' },
    { id: 'done', title: 'Done' }
]

export function emptyTask(status: TaskStatus = 'todo'): Task {
    return { id: crypto.randomUUID(), title: '', status, priority: 'medium', tags: [], createdAt: Date.now(), subtasks: [] }
}

export function useTasks(spaceId: string) {
    const { isBanned, canManageTasks, canUseAgent } = usePermissions()
    const { doc, peerCount } = useYDoc(isBanned ? null : spaceId)
    const { items: legacyItems } = useYArray<Task>(doc, 'tasks')
    const { data: taskEntries, set: setTaskEntry, remove: deleteTaskEntry } = useYMap<Task>(doc, 'tasks-map')
    const apiKeys = useAppStore(s => s.apiKeys)
    const loadedModelId = useModelStore(s => s.loadedModelId)
    const cloudProvider = pickProvider(apiKeys)

    // One-time migration from legacy Y.Array('tasks') to Y.Map('tasks-map') keyed by task.id
    // so concurrent edits never duplicate tasks or corrupt array indices.
    useEffect(() => {
        if (!doc || legacyItems.length === 0) return
        const map = doc.getMap<Task>('tasks-map')
        const arr = doc.getArray<Task>('tasks')
        if (arr.length === 0) return
        doc.transact(() => {
            for (const t of arr.toArray()) {
                if (t?.id && !map.has(t.id)) map.set(t.id, t)
            }
            arr.delete(0, arr.length)
        })
    }, [doc, legacyItems.length])

    const tasks = useMemo(() => {
        const list = Array.from(taskEntries.values())
        list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        return list
    }, [taskEntries])

    const save = useCallback((task: Task) => {
        if (!canManageTasks || isBanned) return
        setTaskEntry(task.id, task)
    }, [canManageTasks, isBanned, setTaskEntry])

    const move = useCallback((id: string, status: TaskStatus) => {
        if (!canManageTasks || isBanned) return
        const existing = taskEntries.get(id)
        if (existing && existing.status !== status) {
            setTaskEntry(id, { ...existing, status })
        }
    }, [canManageTasks, isBanned, taskEntries, setTaskEntry])

    const removeTask = useCallback((id: string) => {
        if (!canManageTasks || isBanned) return
        deleteTaskEntry(id)
    }, [canManageTasks, isBanned, deleteTaskEntry])

    /** Asks a model for 3–5 concrete steps. Prefers the local model when one is loaded. */
    const breakdown = useCallback(async (task: Task): Promise<Subtask[]> => {
        if (!canUseAgent || isBanned) {
            throw new Error('You do not have permission to use AI features in this workspace.')
        }
        const prompt = `Break this task into 3 to 5 concrete, actionable steps: "${task.title}".${task.description ? `\nContext: ${task.description}` : ''}\nReply with ONLY a JSON array of strings, for example ["First step", "Second step"].`
        const messages: LLMMessage[] = [
            { role: 'system', content: 'You plan software tasks. Reply only with JSON.' },
            { role: 'user', content: prompt }
        ]
        let text = ''
        if (loadedModelId) {
            await offlineLLMService.generateStream(messages, token => { text += token })
        } else if (pickProvider(useAppStore.getState().apiKeys)) {
            const currentProvider = pickProvider(useAppStore.getState().apiKeys)!
            const response = await aiService.chat(messages, currentProvider, { temperature: 0.2, maxTokens: 400, disableThinking: true, disableCache: true })
            if (response.error) throw new Error(response.error)
            text = response.content
        } else {
            throw new Error('Connect a model under Settings › Models and keys to break tasks into steps.')
        }
        const match = text.match(/\[[\s\S]*?\]/)
        if (!match) throw new Error('The model didn’t return a list of steps.')
        const steps = JSON.parse(match[0]) as unknown[]
        return steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .map(title => ({ id: crypto.randomUUID(), title: title.trim(), completed: false }))
    }, [canUseAgent, isBanned, loadedModelId])

    return { tasks, peerCount, save, move, remove: removeTask, breakdown, canBreakdown: !!(canUseAgent && !isBanned && (loadedModelId || cloudProvider)), isBanned }
}
