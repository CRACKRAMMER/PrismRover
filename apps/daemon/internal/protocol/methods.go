package protocol

// Protocol constants mirrored from packages/protocol/schema.ts.
const (
	JSONRPCVersion        = "2.0"
	ProtocolVersion       = "1.0.0"
	DefaultDaemonPort     = 7420
	DefaultPTYBufferBytes = 8 * 1024 * 1024 // 8 MiB
)

// Standard JSON-RPC 2.0 and PrismRover application error codes.
const (
	ErrCodeParseError       = -32700
	ErrCodeInvalidRequest   = -32600
	ErrCodeMethodNotFound   = -32601
	ErrCodeInvalidParams    = -32602
	ErrCodeInternalError    = -32603
	ErrCodeUnauthorized     = -32001
	ErrCodeNotFound         = -32004
	ErrCodeConflict         = -32009
	ErrCodeNotImplemented   = -32010
	ErrCodePermissionDenied = -32013
	ErrCodePTYError         = -32020
	ErrCodeSSHError         = -32030
	ErrCodeBootstrapFailed  = -32031
	ErrCodeGitError         = -32040
	ErrCodeAgentError       = -32050
	ErrCodeFilesystemError  = -32060
)

// RPC method names (client -> server).
const (
	MethodSyncHello                = "sync.hello"
	MethodSyncReplay               = "sync.replay"
	MethodNodeInfo                 = "node.info"
	MethodNodeTelemetry            = "node.telemetry"
	MethodSSHListTargets           = "ssh.listTargets"
	MethodSSHUpsertTarget          = "ssh.upsertTarget"
	MethodSSHDeleteTarget          = "ssh.deleteTarget"
	MethodSSHConnect               = "ssh.connect"
	MethodSSHBootstrap             = "ssh.bootstrap"
	MethodSSHManageRemote          = "ssh.manageRemote"
	MethodPortForward              = "port.forward"
	MethodPortList                 = "port.list"
	MethodPortUnforward            = "port.unforward"
	MethodCoordAuthCitadel         = "coord.auth.citadel"
	MethodCoordDeviceRegister      = "coord.device.register"
	MethodCoordDeviceList          = "coord.device.list"
	MethodCoordDeviceRevoke        = "coord.device.revoke"
	MethodCoordTokenCreate         = "coord.token.create"
	MethodCoordSignalOffer         = "coord.signal.offer"
	MethodCoordSignalAnswer        = "coord.signal.answer"
	MethodCoordSignalICE           = "coord.signal.ice"
	MethodCoordNotifyBlind         = "coord.notify.blind"
	MethodRepoList                 = "repo.list"
	MethodRepoAdd                  = "repo.add"
	MethodRepoRemove               = "repo.remove"
	MethodWorktreeCreate           = "worktree.create"
	MethodWorktreeList             = "worktree.list"
	MethodWorktreeRemove           = "worktree.remove"
	MethodGitStatus                = "git.status"
	MethodGitDiff                  = "git.diff"
	MethodGitStage                 = "git.stage"
	MethodGitUnstage               = "git.unstage"
	MethodGitCommit                = "git.commit"
	MethodGitDraftCommit           = "git.draftCommit"
	MethodGitPush                  = "git.push"
	MethodFSListTree               = "fs.listTree"
	MethodFSSearchFiles            = "fs.searchFiles"
	MethodFSReadFile               = "fs.readFile"
	MethodFSCreateFile             = "fs.createFile"
	MethodFSWriteFile              = "fs.writeFile"
	MethodCheckpointList           = "checkpoint.list"
	MethodCheckpointDiff           = "checkpoint.diff"
	MethodCheckpointRollback       = "checkpoint.rollback"
	MethodPTYCreate                = "pty.create"
	MethodPTYList                  = "pty.list"
	MethodPTYAttach                = "pty.attach"
	MethodPTYDetach                = "pty.detach"
	MethodPTYInput                 = "pty.input"
	MethodPTYResize                = "pty.resize"
	MethodPTYKill                  = "pty.kill"
	MethodProviderListProfiles     = "provider.listProfiles"
	MethodProviderUpsertProfile    = "provider.upsertProfile"
	MethodProviderDeleteProfile    = "provider.deleteProfile"
	MethodProviderTestProfile      = "provider.testProfile"
	MethodThreadCreate             = "thread.create"
	MethodThreadFork               = "thread.fork"
	MethodThreadList               = "thread.list"
	MethodThreadGet                = "thread.get"
	MethodThreadEvents             = "thread.events"
	MethodThreadPrompt             = "thread.prompt"
	MethodThreadCancel             = "thread.cancel"
	MethodThreadSetViewMode        = "thread.setViewMode"
	MethodThreadSetPolicy          = "thread.setPolicy"
	MethodThreadRestart            = "thread.restart"
	MethodThreadHandoff            = "thread.handoff"
	MethodAgentListModels          = "agent.listModels"
	MethodAgentListProviders       = "agent.listProviders"
	MethodAgentSaveProvider        = "agent.saveProvider"
	MethodAgentDeleteProvider      = "agent.deleteProvider"
	MethodAgentListCommands        = "agent.listCommands"
	MethodQuestionAnswer           = "question.answer"
	MethodReviewSendInlineComments = "review.sendInlineComments"
	MethodPermissionList           = "permission.list"
	MethodPermissionResolve        = "permission.resolve"
)

// Push notification event names (server -> client).
const (
	EventPTYOutput           = "pty.output"
	EventPTYExit             = "pty.exit"
	EventThreadEvent         = "thread.event"
	EventPermissionRequested = "permission.requested"
	EventPermissionResolved  = "permission.resolved"
	EventQuestionRequested   = "question.requested"
	EventQuestionResolved    = "question.resolved"
	EventNodeAlert           = "node.alert"
	EventNodeTelemetry       = "node.telemetry"
	EventFSChanged           = "fs.changed"
)
