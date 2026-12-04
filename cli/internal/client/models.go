package client

// 本文件中的数据结构与后端 domain.go / placeholders.go / terminals.go 的 JSON 契约一一对应。

// Placeholder 是命令或仓库上的占位符定义。
type Placeholder struct {
	Name      string   `json:"name"`
	ValueMode string   `json:"valueMode"`
	Values    []string `json:"values"`
}

// Repo 是仓库实体。
type Repo struct {
	ID               string        `json:"id"`
	Name             string        `json:"name"`
	Path             string        `json:"path"`
	ShellID          string        `json:"shellId"`
	CloseMode        string        `json:"closeMode"`
	CountdownSeconds int           `json:"countdownSeconds"`
	RunMode          string        `json:"runMode"`
	ProcessOwnership string        `json:"processOwnership"`
	Placeholders     []Placeholder `json:"placeholders"`
	CreatedAt        string        `json:"createdAt"`
}

// RepoDraft 是仓库创建/更新的提交草案。
type RepoDraft struct {
	Name             string        `json:"name"`
	Path             string        `json:"path"`
	CloseMode        string        `json:"closeMode"`
	CountdownSeconds int           `json:"countdownSeconds"`
	RunMode          string        `json:"runMode"`
	ProcessOwnership string        `json:"processOwnership"`
	Placeholders     []Placeholder `json:"placeholders"`
}

// DraftFromRepo 把仓库实体转换为提交草案，用于局部更新时保留未修改字段。
func DraftFromRepo(item Repo) RepoDraft {
	return RepoDraft{
		Name:             item.Name,
		Path:             item.Path,
		CloseMode:        item.CloseMode,
		CountdownSeconds: item.CountdownSeconds,
		RunMode:          item.RunMode,
		ProcessOwnership: item.ProcessOwnership,
		Placeholders:     item.Placeholders,
	}
}

// Command 是命令实体。
type Command struct {
	ID                string        `json:"id"`
	RepoID            string        `json:"repoId"`
	Name              string        `json:"name"`
	Script            string        `json:"script"`
	Note              string        `json:"note"`
	ConfirmBeforeRun  bool          `json:"confirmBeforeRun"`
	ConfirmBeforeStop bool          `json:"confirmBeforeStop"`
	NotifyOnComplete  bool          `json:"notifyOnComplete"`
	ShellID           string        `json:"shellId"`
	CloseMode         string        `json:"closeMode"`
	CountdownSeconds  int           `json:"countdownSeconds"`
	RunMode           string        `json:"runMode"`
	ProcessOwnership  string        `json:"processOwnership"`
	MaxEmbeddedRuns   int           `json:"maxEmbeddedRuns"`
	Placeholders      []Placeholder `json:"placeholders"`
	CreatedAt         string        `json:"createdAt"`
	UpdatedAt         string        `json:"updatedAt"`
}

// CommandDraft 是命令创建/更新的提交草案；ParentID 仅创建时用于挂在收藏夹。
type CommandDraft struct {
	RepoID            string        `json:"repoId"`
	ParentID          string        `json:"parentId"`
	Name              string        `json:"name"`
	Script            string        `json:"script"`
	Note              string        `json:"note"`
	ConfirmBeforeRun  bool          `json:"confirmBeforeRun"`
	ConfirmBeforeStop bool          `json:"confirmBeforeStop"`
	NotifyOnComplete  bool          `json:"notifyOnComplete"`
	ShellID           string        `json:"shellId"`
	CloseMode         string        `json:"closeMode"`
	CountdownSeconds  int           `json:"countdownSeconds"`
	RunMode           string        `json:"runMode"`
	ProcessOwnership  string        `json:"processOwnership"`
	MaxEmbeddedRuns   int           `json:"maxEmbeddedRuns"`
	Placeholders      []Placeholder `json:"placeholders"`
}

// DraftFromCommand 把命令实体转换为提交草案，用于局部更新时保留未修改字段。
func DraftFromCommand(item Command) CommandDraft {
	return CommandDraft{
		RepoID:            item.RepoID,
		Name:              item.Name,
		Script:            item.Script,
		Note:              item.Note,
		ConfirmBeforeRun:  item.ConfirmBeforeRun,
		ConfirmBeforeStop: item.ConfirmBeforeStop,
		NotifyOnComplete:  item.NotifyOnComplete,
		ShellID:           item.ShellID,
		CloseMode:         item.CloseMode,
		CountdownSeconds:  item.CountdownSeconds,
		RunMode:           item.RunMode,
		ProcessOwnership:  item.ProcessOwnership,
		MaxEmbeddedRuns:   item.MaxEmbeddedRuns,
		Placeholders:      item.Placeholders,
	}
}

// CollectionNode 是收藏夹树节点。
type CollectionNode struct {
	ID        string   `json:"id"`
	RepoID    string   `json:"repoId"`
	Type      string   `json:"type"`
	Name      string   `json:"name"`
	Children  []string `json:"children"`
	CreatedAt string   `json:"createdAt"`
	UpdatedAt string   `json:"updatedAt"`
}

// QuickRun 是快捷运行条目（仅配置管理）。
type QuickRun struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	CommandIDs []string `json:"commandIds"`
	CreatedAt  string   `json:"createdAt"`
	UpdatedAt  string   `json:"updatedAt"`
}

// Shell 是可用的终端信息。
type Shell struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Builtin      bool   `json:"builtin"`
	Available    bool   `json:"available"`
	ExePath      string `json:"exePath"`
	ArgsTemplate string `json:"argsTemplate"`
}

// Health 是健康检查响应。
type Health struct {
	OK   bool   `json:"ok"`
	Time string `json:"time"`
}

// Deleted 是删除接口的响应体。
type Deleted struct {
	Deleted bool   `json:"deleted"`
	ID      string `json:"id"`
}

// MoveRequest 是收藏夹移动请求体。
type MoveRequest struct {
	NodeID         string `json:"nodeId"`
	TargetFolderID string `json:"targetFolderId"`
	Index          *int   `json:"index"`
}
