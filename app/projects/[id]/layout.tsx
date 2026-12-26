import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { currentUser } from '../../session.ts';
import { getProject } from '../../../src/projects.ts';
import { getT } from '../../i18n.ts';

export async function generateMetadata(props: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const user = await currentUser();
  if (!user) return {};
  const { id } = await props.params;
  const project = await getProject(user.id, Number(id));
  if (!project) return {};
  return { title: project.name };
}

export default function ProjectLayout({ children }: { children: ReactNode }) {
  return children;
}
