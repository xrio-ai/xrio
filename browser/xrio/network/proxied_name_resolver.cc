// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/network/proxied_name_resolver.h"

#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/location.h"
#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "base/strings/escape.h"
#include "base/task/sequenced_task_runner.h"
#include "base/values.h"
#include "net/base/io_buffer.h"
#include "net/base/isolation_info.h"
#include "net/base/load_flags.h"
#include "net/base/net_errors.h"
#include "net/base/network_anonymization_key.h"
#include "net/base/network_handle.h"
#include "net/http/http_response_headers.h"
#include "net/log/net_log_with_source.h"
#include "net/proxy_resolution/proxy_info.h"
#include "net/proxy_resolution/proxy_resolution_request.h"
#include "net/proxy_resolution/proxy_resolution_service.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "net/url_request/url_request.h"
#include "net/url_request/url_request_context.h"

namespace xrio {

namespace {

constexpr char kNameRequestOrigin[] = "http://name-request.invalid/";

// No answer about one name's addresses comes near this.
constexpr size_t kMaxAnswerBytes = 16 * 1024;
constexpr int kReadBytes = 4 * 1024;

constexpr net::NetworkTrafficAnnotationTag kTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("xrio_webrtc_name_request", R"(
      semantics {
        sender: "WebRTC"
        description:
          "Asks the page's proxy for the addresses of a name the page gave "
          "WebRTC, such as a remote ICE candidate's, where the page's WebRTC "
          "IP handling policy keeps its traffic inside the proxy, so that the "
          "name is not looked up on the machine."
        trigger:
          "A page adds a remote ICE candidate whose address is a name, under "
          "a WebRTC IP handling policy without non-proxied UDP."
        data: "The name."
        destination: PROXY
        user_data {
          type: OTHER
        }
        last_reviewed: "2026-10-22"
      }
      policy {
        cookies_allowed: NO
        setting: "None."
        policy_exception_justification: "The page's own WebRTC request."
      })");

// The isolation of a name request keyed with `key`. A URLRequest needs one
// where the network context requires a key. Chromium builds one from a key
// alone only where it must, since such an isolation lacks the frame's own
// site, which only a cache or credentials would use; a name request uses
// neither. A frame without a key gets an isolation of its own.
net::IsolationInfo IsolationFor(const net::NetworkAnonymizationKey& key) {
  return key.IsEmpty() ? net::IsolationInfo::CreateTransient(std::nullopt)
                       : net::IsolationInfo::DoNotUseCreatePartialFromNak(key);
}

// Whether `address` is of `family`. An unset or unspecified family takes
// either, as the machine's resolver does.
bool IsFamily(const net::IPAddress& address,
              std::optional<net::AddressFamily> family) {
  if (!family || *family == net::ADDRESS_FAMILY_UNSPECIFIED) {
    return true;
  }
  return *family == net::ADDRESS_FAMILY_IPV4 ? address.IsIPv4()
                                             : address.IsIPv6();
}

}  // namespace

GURL NameRequestUrl(const std::string& host_name) {
  return GURL(std::string(kNameRequestOrigin) + "?name=" +
              base::EscapeQueryParamValue(host_name, /*use_plus=*/false));
}

// One name, from the proxy's resolution to the callback.
class ProxiedNameResolver::Request final : public net::URLRequest::Delegate {
 public:
  Request(ProxiedNameResolver& owner,
          std::string host_name,
          std::optional<net::AddressFamily> family,
          bool enable_mdns,
          Callback callback)
      : owner_(owner),
        host_name_(std::move(host_name)),
        family_(family),
        enable_mdns_(enable_mdns),
        callback_(std::move(callback)) {}

  void Start() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    const int result =
        owner_->context_->proxy_resolution_service()->ResolveProxy(
            NameRequestUrl(host_name_), "GET", owner_->network_anonymization_key_,
            net::handles::kInvalidNetworkHandle, &proxy_info_,
            base::BindOnce(&Request::OnProxyResolved, base::Unretained(this)),
            &proxy_request_, net::NetLogWithSource(), net::DEFAULT_PRIORITY);
    if (result != net::ERR_IO_PENDING) {
      OnProxyResolved(result);
    }
  }

  // net::URLRequest::Delegate:
  void OnReceivedRedirect(net::URLRequest* request,
                          const net::RedirectInfo& redirect_info,
                          bool* defer_redirect) override {
    // The Relay never redirects a name request, and a redirect's target is
    // not the proxy's answer.
    Finish({});
  }
  void OnResponseStarted(net::URLRequest* request, int net_error) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (net_error != net::OK || request->GetResponseCode() != 200) {
      Finish({});
      return;
    }
    buffer_ = base::MakeRefCounted<net::IOBufferWithSize>(kReadBytes);
    Read();
  }
  void OnReadCompleted(net::URLRequest* request, int bytes_read) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (Append(bytes_read)) {
      Read();
    }
  }

 private:
  void OnProxyResolved(int result) {
    // Out of the resolution service's callback, which owns the request
    // object this is about to drop, and out of Start, so that the callback
    // never runs inside Resolve.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&Request::Continue, weak_factory_.GetWeakPtr(), result));
  }

  void Continue(int result) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    proxy_request_.reset();
    if (result != net::OK) {
      Finish({});
      return;
    }
    if (proxy_info_.is_direct()) {
      // A context with no proxy: the machine is the page's way out.
      owner_->machine_resolver_.Run(
          host_name_, family_, enable_mdns_,
          base::BindOnce(&Request::Finish, weak_factory_.GetWeakPtr()));
      return;
    }
    url_request_ = owner_->context_->CreateRequest(
        NameRequestUrl(host_name_), net::DEFAULT_PRIORITY, this,
        kTrafficAnnotation, net::handles::kInvalidNetworkHandle);
    url_request_->SetExtraRequestHeaderByName(kNameRequestHeader, "1",
                                              /*overwrite=*/true);
    url_request_->set_isolation_info(
        IsolationFor(owner_->network_anonymization_key_));
    // Each name is asked afresh, and the request, the browser's own, sends
    // no cookie or HTTP authentication.
    url_request_->SetLoadFlags(net::LOAD_DISABLE_CACHE);
    url_request_->set_disallow_credentials();
    url_request_->Start();
  }

  void Read() {
    for (;;) {
      const int bytes_read = url_request_->Read(buffer_.get(), kReadBytes);
      if (bytes_read == net::ERR_IO_PENDING || !Append(bytes_read)) {
        return;
      }
    }
  }

  // Takes what a read gave, and returns whether to read on. At the end of
  // the answer, or on an error or an answer too long, it finishes.
  bool Append(int bytes_read) {
    if (bytes_read < 0) {
      Finish({});
      return false;
    }
    if (bytes_read == 0) {
      Finish(Addresses());
      return false;
    }
    body_.append(buffer_->data(), static_cast<size_t>(bytes_read));
    if (body_.size() > kMaxAnswerBytes) {
      Finish({});
      return false;
    }
    return true;
  }

  // The addresses of the asked family in the Relay's answer,
  // `{"addresses":[...]}`; none for anything else.
  net::IPAddressList Addresses() const {
    net::IPAddressList addresses;
    const std::optional<base::DictValue> answer =
        base::JSONReader::ReadDict(body_, base::JSON_PARSE_RFC);
    const base::ListValue* listed =
        answer ? answer->FindList("addresses") : nullptr;
    if (!listed) {
      return addresses;
    }
    for (const base::Value& entry : *listed) {
      net::IPAddress address;
      if (entry.is_string() && address.AssignFromIPLiteral(entry.GetString()) &&
          IsFamily(address, family_)) {
        addresses.push_back(address);
      }
    }
    return addresses;
  }

  // Runs the callback and has the owner destroy this request: the last thing
  // a request does.
  void Finish(const net::IPAddressList& addresses) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    std::move(callback_).Run(addresses);
    owner_->Finish(base::PassKey<Request>(), this);
  }

  const raw_ref<ProxiedNameResolver> owner_;
  const std::string host_name_;
  const std::optional<net::AddressFamily> family_;
  const bool enable_mdns_;
  Callback callback_;
  net::ProxyInfo proxy_info_;
  std::unique_ptr<net::ProxyResolutionRequest> proxy_request_;
  std::unique_ptr<net::URLRequest> url_request_;
  scoped_refptr<net::IOBufferWithSize> buffer_;
  std::string body_;
  SEQUENCE_CHECKER(sequence_checker_);
  base::WeakPtrFactory<Request> weak_factory_{this};
};

ProxiedNameResolver::ProxiedNameResolver(
    net::URLRequestContext& context,
    const net::NetworkAnonymizationKey& network_anonymization_key,
    MachineResolver machine_resolver)
    : context_(context),
      network_anonymization_key_(network_anonymization_key),
      machine_resolver_(std::move(machine_resolver)) {}

ProxiedNameResolver::~ProxiedNameResolver() = default;

void ProxiedNameResolver::Resolve(const std::string& host_name,
                                  std::optional<net::AddressFamily> family,
                                  bool enable_mdns,
                                  Callback callback) {
  auto request = std::make_unique<Request>(*this, host_name, family,
                                           enable_mdns, std::move(callback));
  Request* started = request.get();
  requests_.insert(std::move(request));
  started->Start();
}

void ProxiedNameResolver::Finish(base::PassKey<Request>, Request* request) {
  auto found = requests_.find(request);
  CHECK(found != requests_.end());
  requests_.erase(found);
}

}  // namespace xrio
