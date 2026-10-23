// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/proxied_udp_network.h"

#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/strings/strcat.h"
#include "base/task/sequenced_task_runner.h"
#include "base/uuid.h"

namespace xrio {

NameOnlyMdnsResponder::NameOnlyMdnsResponder() {
  DETACH_FROM_SEQUENCE(sequence_checker_);
}

NameOnlyMdnsResponder::~NameOnlyMdnsResponder() = default;

void NameOnlyMdnsResponder::CreateNameForAddress(
    const webrtc::IPAddress& address,
    NameCreatedCallback callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  Name& name = names_[address];
  if (name.holders++ == 0) {
    // As Chrome's responder makes its names (services/network/mdns_responder.cc).
    name.name =
        base::StrCat({base::Uuid::GenerateRandomV4().AsLowercaseString(), ".local"});
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](NameCreatedCallback callback, webrtc::IPAddress address,
             std::string name) { callback(address, name); },
          std::move(callback), address, name.name));
}

void NameOnlyMdnsResponder::RemoveNameForAddress(
    const webrtc::IPAddress& address,
    NameRemovedCallback callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  const auto found = names_.find(address);
  const bool removed = found != names_.end() && --found->second.holders == 0;
  if (removed) {
    names_.erase(found);
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce([](NameRemovedCallback callback,
                                   bool removed) { callback(removed); },
                                std::move(callback), removed));
}

namespace {

class ProxiedUdpNetworkManager final : public webrtc::NetworkManagerBase {
 public:
  ProxiedUdpNetworkManager(std::unique_ptr<webrtc::NetworkManager> blocked,
                           scoped_refptr<NameOnlyMdnsResponder> responder)
      : blocked_(std::move(blocked)), responder_(std::move(responder)) {
    set_enumeration_permission(ENUMERATION_BLOCKED);
  }

  ~ProxiedUdpNetworkManager() override {
    blocked_->UnsubscribeNetworksChanged(this);
  }

  // webrtc::NetworkManager:
  void Initialize() override { blocked_->Initialize(); }

  void StartUpdating() override {
    if (!subscribed_) {
      subscribed_ = true;
      blocked_->SubscribeNetworksChanged(this,
                                         [this] { NotifyNetworksChanged(); });
    }
    blocked_->StartUpdating();
  }

  void StopUpdating() override { blocked_->StopUpdating(); }

  std::vector<const webrtc::Network*> GetNetworks() const override {
    return {};
  }

  std::vector<const webrtc::Network*> GetAnyAddressNetworks() override {
    std::vector<const webrtc::Network*> networks;
    for (const webrtc::Network* network :
         NetworkManagerBase::GetAnyAddressNetworks()) {
      if (network->family() == AF_INET) {
        networks.push_back(network);
      }
    }
    return networks;
  }

  bool GetDefaultLocalAddress(int family,
                              webrtc::IPAddress* address) const override {
    if (family != AF_INET) {
      return false;
    }
    // 127.0.0.1, in host byte order.
    *address = webrtc::IPAddress(0x7f000001u);
    return true;
  }

  webrtc::MdnsResponderInterface* GetMdnsResponder() const override {
    return responder_.get();
  }

 private:
  const std::unique_ptr<webrtc::NetworkManager> blocked_;
  const scoped_refptr<NameOnlyMdnsResponder> responder_;
  bool subscribed_ = false;
};

}  // namespace

std::unique_ptr<webrtc::NetworkManager> CreateProxiedUdpNetworkManager(
    std::unique_ptr<webrtc::NetworkManager> blocked,
    scoped_refptr<NameOnlyMdnsResponder> responder) {
  return std::make_unique<ProxiedUdpNetworkManager>(std::move(blocked),
                                                    std::move(responder));
}

}  // namespace xrio
