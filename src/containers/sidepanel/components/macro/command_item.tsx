import PropTypes from 'prop-types';
import React from 'react';
import { findDOMNode } from 'react-dom';
import { Button, Tooltip } from 'antd';
import { PlusOutlined } from '@ant-design/icons';

import { commandText } from '@/common/command';
import { MacroCommand } from '@/common/convert_utils';
import { compose, repeatStr } from '@/common/ts_utils';
import { cn } from '@/common/utils';
import { getBreakpoints, getDoneCommandIndices, getErrorCommandIndices, getWarningCommandIndices, isFocusOnCommandTable } from '@/recomputed';
import { State } from '@/reducers/state';
import { DragSource, DragSourceConnector, DragSourceMonitor, DropTarget, DropTargetConnector, DropTargetMonitor } from 'react-dnd';

enum ItemTypes {
  Command = 'command'
}

type Command = MacroCommand & {
  realIndex: number;
}

type CommandTableStatusProps = ReturnType<typeof commandTableStatusProps>

type CommandRowStatusProps = CommandTableStatusProps & {
  editing: State['editor']['editing'];
  player:  State['player'];
}

/**
 * Map store state to the command index lists and keyboard focus flag both macro command tables read.
 * @param state the store state
 * @returns the current macro's breakpoint, done, error, and warning command indices, and whether the command table holds keyboard focus
 */
export function commandTableStatusProps (state: State) {
  return {
    breakpointIndices:       getBreakpoints(state),
    doneCommandIndices:      getDoneCommandIndices(state),
    errorCommandIndices:     getErrorCommandIndices(state),
    warningCommandIndices:   getWarningCommandIndices(state),
    canUseKeyboardShortcuts: isFocusOnCommandTable(state)
  }
}

/**
 * Pick the status classes of one command row in a macro command table.
 * @param tableProps the table's editing state, player state, per-macro command index lists, and keyboard focus
 * @param record     the row's command
 * @param index      the row's command index within the macro
 * @returns the row's class names, space-separated
 */
export function commandRowClassName (tableProps: CommandRowStatusProps, record: MacroCommand, index: number): string {
  const { editing, player, breakpointIndices, doneCommandIndices, errorCommandIndices, warningCommandIndices } = tableProps
  const { nextCommandIndex } = player
  const classNames: string[] = []

  if (breakpointIndices.indexOf(index) !== -1) {
    classNames.push('breakpoint-command')
  }

  if (record.cmd === 'comment' || record.cmd === '') {
    classNames.push('comment-command')
  }

  if (!tableProps.canUseKeyboardShortcuts) {
    classNames.push('blur')
  }

  if (index === nextCommandIndex) {
    classNames.push('running-command')
  } else if (warningCommandIndices.indexOf(index) !== -1) {
    classNames.push('warning-command')
  } else if (errorCommandIndices.indexOf(index) !== -1) {
    classNames.push('error-command')
  } else if (doneCommandIndices.indexOf(index) !== -1) {
    classNames.push('done-command')
  }

  if (index === editing.meta.selectedIndex) {
    classNames.push('selected-command')
  }

  return classNames.join(' ')
}

type CommandItemProps = {
  index:              number;
  command:            Command;
  style?:             Record<string, string>;
  columnWidths:       Record<string, number>;
  tableWidth:         number;
  className?:         string;
  attributes?:        Record<string, string>;
  onClick:            (e: MouseEvent, command: Command) => void;
  onContextMenu:      (e: MouseEvent, command: Command) => void;
  onMouseEnterTarget: (e: MouseEvent, command: Command) => void;
  onMouseLeaveTarget: (e: MouseEvent, command: Command) => void;
  onMoveCommand:      (fromIndex: number, toIndex: number) => void;
  onDragStart:        (itemIndex: number) => void;
  onDragEnd:          (itemIndex: number) => void;
  children?:          React.ReactNode;
}

type CommandOperationsProps = {
  command:         Command;
  editable:        boolean;
  minWidth:        number;
  onToggleComment: (e: MouseEvent, command: Command) => void;
  onDuplicate:     (e: MouseEvent, command: Command) => void;
}

class InternalCommandItem extends React.Component<CommandItemProps> {
  static propTypes = {
    style:              PropTypes.object,
    columnWidths:       PropTypes.object.isRequired,
    tableWidth:         PropTypes.number.isRequired,
    className:          PropTypes.string,
    attributes:         PropTypes.object,
    command:            PropTypes.object.isRequired,
    onClick:            PropTypes.func.isRequired,
    onContextMenu:      PropTypes.func.isRequired,
    onMouseEnterTarget: PropTypes.func.isRequired,
    onMouseLeaveTarget: PropTypes.func.isRequired,
    onMoveCommand:      PropTypes.func.isRequired,
    onDragStart:        PropTypes.func.isRequired,
    onDragEnd:          PropTypes.func.isRequired,
    children:           PropTypes.node
  }

  static defaultProps = {
    style:      {},
    attributes: {},
    className:  ''
  }

  onClick = (e: MouseEvent): void => {
    this.props.onClick(e, this.props.command)
  }

  onContextMenu = (e: MouseEvent): void => {
    this.props.onContextMenu(e, this.props.command)
  }

  render () {
    const { index, command, isDragging, connectDropTarget, connectDragSource } = this.props as any
    const decorate = compose(connectDragSource, connectDropTarget)
      /*
        {
          "serialFixed": 30,
          "cmd": 0.3,
          "target": 0.4,
          "value": 0.3,
          "opsFixed": 70
        }
      */
      // console.log('this.props.columnWidths:>>', this.props.columnWidths)
      let columnWidths = this.props.columnWidths
      let tableWidth = this.props.tableWidth

    return decorate(
      <div
        {...this.props.attributes}
        style={this.props.style}
        className={cn(this.props.className || '', { dragging: isDragging })}
        onClick={this.onClick as any}
        onContextMenu={this.onContextMenu as any}
      >
        <div className="row-col index-col" style={{ width: columnWidths.serialFixed }} >{index}</div>
        <div className="row-col command-col" style={{ width : columnWidths.cmd * tableWidth, maxWidth: columnWidths.cmdMaxFixed }} title={commandText(command.cmd)}>
          {repeatStr(command.indent * 2, '\u00A0')}{commandText(command.cmd)}
        </div>        
        <div
          className="row-col target-col"
          title={command.target}
          style={{ width: columnWidths.target * tableWidth }} 
          onMouseEnter={(e) => this.props.onMouseEnterTarget(e as any, command)}
          onMouseLeave={(e) => this.props.onMouseLeaveTarget(e as any, command)}
        >
          {command.target}
        </div>
        <div className="row-col value-col" title={command.value}  style={{ width: columnWidths.value * tableWidth }} >
          {command.value}
        </div>
        {this.props.children}
      </div>
    )
  }
}

/**
 * Render the operations cell of one command row: the comment toggle, with the command description as its tooltip, and the duplicate button.
 * @param props the row's command, whether the macro accepts edits, the cell's minimum width, and the comment toggle and duplicate handlers
 * @returns the operations cell
 */
export function CommandOperationsColumn (props: CommandOperationsProps) {
  const { command, editable } = props
  const hasDescription = command.description && command.description.length > 0

  return (
    <div className="row-col op-col"  style={{ minWidth: props.minWidth }}>
      {hasDescription ? (
        <Tooltip title={command.description}>
          <Button
            disabled={!editable}
            type="primary"
            shape="circle"
            size="small"
            className='commentout-button'
            onClick={(e) => {
              props.onToggleComment(e as any, command)
              e.stopPropagation()
            }}
          >
          </Button>
        </Tooltip>
      ) : (
        <Button
          disabled={!editable}
          shape="circle"
          size="small"
          className='commentout-button'
          onClick={(e) => {
            props.onToggleComment(e as any, command)
            e.stopPropagation()
          }}
        >
        </Button>
      )}
      <Button
        disabled={!editable}
        shape="circle"
        size="small"
        onClick={(e) => {
          props.onDuplicate(e as any, command)
          e.stopPropagation()
        }}
      >
        <PlusOutlined />
      </Button>
    </div>
  )
}

export const CommandItem = compose(
  DragSource(
    ItemTypes.Command,
    {
      beginDrag: (props: CommandItemProps) => {
        return {
          index: props.command.realIndex
        }
      },
      isDragging: (props: CommandItemProps, monitor: DragSourceMonitor): boolean => {
        return monitor.getItem().index === props.command.realIndex
      }
    },
    (connect: DragSourceConnector, monitor: DragSourceMonitor) => ({
      connectDragSource: connect.dragSource(),
      isDragging:        monitor.isDragging()
    })
  ),
  DropTarget(
    ItemTypes.Command,
    {
      hover: (props: CommandItemProps, monitor: DropTargetMonitor, component: InternalCommandItem | null): void => {
        if (!component) {
          return
        }

        const dragIndex: number = monitor.getItem().index
        const hoverIndex: number = props.command.realIndex

        if (dragIndex === hoverIndex) {
          return
        }

        const hoverBoundingRect = (findDOMNode( component,) as Element).getBoundingClientRect()
        const halfHeight        = hoverBoundingRect.height / 2
        const clientOffset      = monitor.getClientOffset()

        if (!clientOffset) {
          return
        }

        const yInElement = clientOffset.y - hoverBoundingRect.top

        // Only perform the move when the mouse has crossed half of the items height
        // When dragging downwards, only move when the cursor is below 50%
        // When dragging upwards, only move when the cursor is above 50%

        // Dragging downwards
        if (dragIndex < hoverIndex && yInElement < halfHeight) {
          return
        }

        // Dragging upwards
        if (dragIndex > hoverIndex && yInElement > halfHeight) {
          return
        }

        props.onMoveCommand(dragIndex, hoverIndex)

        // Note: we're mutating the monitor item here!
        // Generally it's better to avoid mutations,
        // but we don't have id for command, so have to update index here
        monitor.getItem().index = hoverIndex
      }
    },
    (connect: DropTargetConnector) => ({
      connectDropTarget: connect.dropTarget()
    })
  )
)(InternalCommandItem)
