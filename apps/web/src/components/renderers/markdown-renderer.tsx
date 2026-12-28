import type React from 'react';
import ReactMarkdown from 'react-markdown';
import type { Node } from '@canopy/graph';

export interface MarkdownRendererProperties {
  node: Node;
  className?: string;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProperties> = ({
  node,
  className = '',
}) => {
  const content = node.properties.get('content');

  if (typeof content !== 'string') {
    return <div className="text-red-500">Invalid markdown content</div>;
  }

  return (
    <div className={`prose dark:prose-invert ${className}`}>
      <ReactMarkdown>{content}</ReactMarkdown>
    </div>
  );
};
