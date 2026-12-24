export interface TeamManagementProps {
  companyId: string;
  currentUserId: string;
  currentUserRole: "owner" | "admin" | "member";
  canManageTeam: boolean;
  canInvite: boolean;
}

export interface MembersListProps {
  companyId: string;
  currentUserId: string;
  currentUserRole: "owner" | "admin" | "member";
  search: string;
  roleFilter: "all" | "owner" | "admin" | "member";
  onSearchChange: (search: string) => void;
  onRoleFilterChange: (role: "all" | "owner" | "admin" | "member") => void;
}

export interface InvitationsListProps {
  companyId: string;
}

export interface InviteFormModalProps {
  companyId: string;
  currentUserRole: "owner" | "admin" | "member";
  onClose: () => void;
}
